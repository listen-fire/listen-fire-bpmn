// The whole pipeline: a checked program in, BPMN XML out. Only a program
// whose check has no error is drawn; any other gets its check's diagnostics
// back, so the picture can never disagree with what the checker decided.

import {
  SUPPORTED_STORY_ANALYSIS_VERSIONS,
  diagnosticSeverity,
  initParser,
  languageVersionDiagnostic,
  parseProgram,
  type CatalogSnapshot,
  type Diagnostic,
  type LanguageVersion,
  type StoryAnalysis,
} from '@listen-fire/movement-lang';

import { AnalysisIndex } from './analysis.js';
import { renderBpmn } from './bpmn.js';
import type { StepFacts } from './facts.js';
import { lowerProgram } from './lower.js';
import { FIRST_PARTY_VOCABULARY, type Vocabulary } from './vocabulary.js';

/** This renderer's release. Its line reads the programs of one listen-fire
 *  compatibility key: this one reads 0.17. */
export const RENDERER_VERSION = '0.17.0';

export type Rendering =
  | {
      ok: true;
      xml: string;
      /** A fact sheet per step drawn from a statement, by element id. */
      steps: StepFacts[];
      /** Things drawn as "Unmapped", or not drawn, each said once. */
      warnings: string[];
    }
  | {
      ok: false;
      /** The check's errors (with its other diagnostics), or the refusal of
       *  the program's pin. */
      diagnostics: Diagnostic[];
    };

export interface RenderInput {
  /** The checker's story analysis of `source`: `storyAnalysisInRust(source,
   *  snapshot, { languageVersion })`. */
  analysis: StoryAnalysis;
  /** The pin the program is saved with: the release it was written against. */
  languageVersion: LanguageVersion;
  /** The snapshot the analysis was made with. Its saved files are where a
   *  movement imported from another file is read from, to draw it as its own
   *  process; without it, such a call is drawn as an opaque call. */
  snapshot?: CatalogSnapshot;
  /** What to call each system, by adapter. Defaults to the first-party names. */
  vocabulary?: Vocabulary;
  /** The file's name, for the documentation. */
  fileName?: string;
}

export async function renderProgram(source: string, input: RenderInput): Promise<Rendering> {
  const refusal = languageVersionDiagnostic(input.languageVersion);
  if (refusal !== undefined) return { ok: false, diagnostics: [refusal] };
  if (!SUPPORTED_STORY_ANALYSIS_VERSIONS.includes(input.analysis.storyAnalysisVersion)) {
    throw new Error(
      `story analysis version ${input.analysis.storyAnalysisVersion} is not one this renderer reads (${SUPPORTED_STORY_ANALYSIS_VERSIONS.join(', ')})`,
    );
  }
  // A pin the analysing release does not read comes back as its version
  // diagnostic alone, with every list empty; a read analysis always has the
  // file's scope.
  if (input.analysis.scopes.length === 0 || input.analysis.diagnostics.some((d) => diagnosticSeverity(d) === 'error')) {
    return { ok: false, diagnostics: input.analysis.diagnostics };
  }
  await initParser();
  const program = parseProgram(source, { languageVersion: input.languageVersion });
  const vocabulary = input.vocabulary ?? FIRST_PARTY_VOCABULARY;
  const diagram = lowerProgram({
    program,
    source,
    analysis: new AnalysisIndex(input.analysis, vocabulary),
    languageVersion: input.languageVersion,
    vocabulary,
    ...(input.snapshot === undefined ? {} : { snapshot: input.snapshot }),
    ...(input.fileName === undefined ? {} : { fileName: input.fileName }),
  });
  const { xml, steps } = await renderBpmn(diagram, { exporterVersion: RENDERER_VERSION });
  return { ok: true, xml, steps, warnings: [...new Set(diagram.warnings)] };
}
