import { z } from 'zod';

export const MODES = ['plan', 'approve', 'auto'] as const;
export type Mode = (typeof MODES)[number];

export const STEPS = ['goal', 'scout', 'vet', 'propose', 'blueprint', 'build', 'ship'] as const;
export type Step = (typeof STEPS)[number];

// ---- What the model returns. Each schema is also sent to it as JSON Schema. ----

export const Intent = z.object({
  action: z.enum(['build', 'change', 'scout', 'reply']),
  name: z.string().describe('build: a short product name, 1-3 words. Otherwise empty'),
  folder: z.string().default('').describe('change: the folder they named, exactly as written. Otherwise empty'),
  idea: z.string().describe('build or change: what they want, in full, with every detail they gave. Otherwise empty'),
  query: z.string().describe('scout: 2-3 plain keywords for a GitHub search. Otherwise empty'),
  reply: z.string().describe('reply: what to say back. Otherwise empty'),
});

const Question = z.object({
  question: z.string(),
  options: z.array(z.string()).describe('2-4 short likely answers'),
});
export const Questions = z.object({ questions: z.array(Question).min(1).max(5) });
/** For a change, which may be clear already. */
export const ChangeQuestions = z.object({ questions: z.array(Question).max(4) });

export const Brief = z.object({
  name: z.string().describe('Short product name'),
  summary: z.string(),
  users: z.string(),
  mustHaves: z.array(z.string()).min(1),
  outOfScope: z.array(z.string()),
  commercial: z.boolean().describe('Will it be sold or used in a business?'),
});
export type Brief = z.infer<typeof Brief> & {
  /** What the user typed and answered, word for word. Every later step sees it next to the brief. */
  request?: string;
  /** For a change to an existing project: what the change is called. */
  title?: string;
};

/** The goal of a change. Nothing here asks about the project as a whole, or the model would describe that instead. */
export const ChangeBrief = z.object({
  title: z.string().describe('The change itself in 3 to 8 words, such as "Add a dark mode switch". Never the name of the project'),
  summary: z.string().describe('What will be different once this is done, in 1 or 2 sentences. Do not describe the project'),
  mustHaves: z.array(z.string()).min(1).max(6).describe('What the user will be able to see or check afterwards. Only what they asked for'),
  outOfScope: z.array(z.string()).max(3).describe('Only what they might wrongly expect from this change. Usually empty'),
});

const Part = z.object({
    name: z.string().describe('A part of the app, or "whole app"'),
    queries: z.array(z.string()).min(1).max(3)
      .describe('GitHub repository searches: 2-3 plain keywords each, no qualifiers'),
});
export const ScoutPlan = z.object({
  parts: z.array(Part).min(1).max(5),
  fromList: z.array(z.string()).max(8).describe("owner/name of projects on the user's own list that could really help here. Usually none or a few"),
});
export type ScoutPlan = z.infer<typeof ScoutPlan>;
export const ChangeScout = ScoutPlan.extend({ parts: z.array(Part).max(3).describe('Leave empty unless other projects could save real work here') });

export const FitReport = z.object({
  repos: z.array(z.object({
    repo: z.string(),
    fit: z.number().min(0).max(10).describe('How well it covers the part it was found for'),
    extract: z.number().min(0).max(10).describe('10 = easy to lift out, 0 = tangled'),
    note: z.string().describe('One sentence: what to take from it, or why not'),
  })),
});
export type FitReport = z.infer<typeof FitReport>;

export const Proposal = z.object({
  stacks: z.array(z.object({
    kind: z.enum(['fork', 'compose', 'lean']),
    title: z.string(),
    pitch: z.string(),
    tech: z.array(z.string()),
    repos: z.array(z.object({ repo: z.string(), use: z.string() })),
    risks: z.array(z.string()),
    newCodePercent: z.number().min(0).max(100),
  })).min(2).max(3),
  recommended: z.enum(['fork', 'compose', 'lean']),
  why: z.string(),
});
export type Proposal = z.infer<typeof Proposal>;
export type Stack = Proposal['stacks'][number];

export const IMAGES = ['node:22-bookworm', 'python:3.13-bookworm', 'golang:1.27-bookworm'] as const;

/** For existing projects, which may need more than new apps are built with. */
export const PROJECT_IMAGES = [...IMAGES, 'node:24-bookworm', 'python:3.11-bookworm', 'rust:1-bookworm', 'ruby:3.4-bookworm', 'maven:3-eclipse-temurin-21'] as const;

const Health = z.object({ port: z.number().int().min(1).max(65535), path: z.string().startsWith('/') }).nullable()
  .describe('HTTP check that shows the app is up, or null if it is not a server');

/** What the model makes of an existing project. */
export const About = z.object({
  name: z.string().describe('What the project is called'),
  summary: z.string().describe('What it does and how it is put together, in 2 to 4 sentences'),
  language: z.string(),
  image: z.enum(PROJECT_IMAGES).describe('The Docker image closest to what the project needs'),
  install: z.string().describe('Shell command that installs everything the tests need, or empty'),
  test: z.string().describe('Shell command that runs the existing tests, or empty if there are none'),
  start: z.string().describe('Shell command that starts the app, or empty'),
  health: Health,
  conventions: z.string().describe('Style and rules that new code here must follow'),
  limits: z.array(z.string()).describe('What cannot be run or tested in a plain Linux container, such as a database or an iOS build'),
});
export type About = z.infer<typeof About>;

export const Blueprint = z.object({
  architecture: z.string(),
  image: z.enum(IMAGES).describe('Docker image that every command runs in'),
  files: z.array(z.object({ path: z.string(), purpose: z.string() })),
  tasks: z.array(z.object({
    title: z.string(),
    detail: z.string(),
    borrow: z.array(z.string()).describe('owner/name of each repo this task borrows from'),
    test: z.string().describe('Shell command that exits 0 only when this task works'),
  })).min(1).max(15),
  start: z.string().describe('Shell command that starts the app'),
  health: Health,
  paidServices: z.array(z.string()).describe('Any service that costs money or needs an account'),
});
export type Blueprint = Omit<z.infer<typeof Blueprint>, 'image'> & { image: (typeof PROJECT_IMAGES)[number] };
/** For a change to an existing project: how it runs is already known. */
export const ChangeBlueprint = Blueprint.omit({ image: true, start: true, health: true });

// ---- What Rogue records itself. ----

export type LicenseTier = 'permissive' | 'copyleft' | 'blocked';
export interface LicenseInfo { id: string; tier: LicenseTier; note?: string }

export interface Candidate {
  repo: string; part: string; description: string; url: string;
  stars: number; pushedAt: string; archived: boolean; sizeKb: number;
}

export interface Vetted extends Candidate {
  sha: string;
  license: LicenseInfo;
  upkeep: number;           // 0-10
  security: number | null;  // OpenSSF Scorecard, 0-10; null when it has no entry
  fit: number | null;       // null until the model has judged it
  extract: number | null;
  note: string;
  score: number;            // 0-100
}

export interface Borrowed {
  repo: string; sha: string; license: string; licensePath: string | null;
  from: string; to: string; reason: string; sha256: string;
}

export interface TaskState { status: 'todo' | 'done' | 'skipped'; commit?: string }

/** A project that Rogue did not start. Rogue tries things out in a copy, and writes what passes to the user's folder. */
export interface Existing {
  /** The user's own folder. */
  origin: string;
  /** The part of it they were in, or empty. */
  focus: string;
  /** Commits in the copy: the start, and the last one whose files are in the user's folder. */
  base: string; landed: string;
  /** Every step written to the user's folder, from and to, so that it can be undone. */
  landings: [string, string][];
  /** How far things were when the latest request began. */
  mark: { landings: number; tasks: number; borrowed: Borrowed[] };
  /** What the credits were last written for. */
  credited?: string;
  license: string;
  about?: About;
  /** How things were before any change. `tests` is null when there are none. */
  baseline?: { tests: boolean | null; output: string; flagged: string[] };
}

export interface State {
  version: 1;
  idea: string;
  existing?: Existing;
  step: Step | 'done';
  mode: Mode;
  budgetUsd: number;
  spentUsd: number;
  brief?: Brief;
  scout?: ScoutPlan;
  candidates?: Candidate[];
  vetted?: Vetted[];
  proposal?: Proposal;
  chosen?: Stack['kind'];
  blueprint?: Blueprint;
  tasks: TaskState[];
  /** Commit to return to if the current task is abandoned. */
  taskBase?: string;
  /** Credits as they were at `taskBase`. */
  borrowedBase?: Borrowed[];
  borrowed: Borrowed[];
  /** "owner/name|LICENSE" pairs the user has accepted. */
  licenseOk: string[];
}
