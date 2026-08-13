import type { BreakingChange } from '../types.js';

/**
 * The one-click "file this" action offered wherever Drift shows a breaking
 * change — content-only. Everything here is pure and side-effect free on
 * purpose: the CLI's interactive prompt and the VS Code extension's report
 * webview each drive their own git/`gh`/Octokit calls (different runtimes,
 * different credentials), but both need the exact same title, body, marker,
 * and branch name for the same finding. Building that text in one place is
 * what keeps an issue filed from the terminal indistinguishable from one
 * filed by clicking a button in the editor.
 */

export type IssueBranchAction = 'issue' | 'branch' | 'both';
export type IssueBranchScope = 'change' | 'package';

/** One or more breaking changes bundled into a single issue/branch. */
export interface IssueBranchTarget {
  dependency: string;
  changes: readonly BreakingChange[];
}

/**
 * Group breaking changes for the action's scope.
 *
 * `'package'` folds every finding for one dependency into a single target,
 * matching `codeScanning.granularity`'s `'package'` mode. `'change'` gives
 * each finding its own target, one per element of `changes` — used when the
 * action is triggered from an individual row rather than a group header.
 */
export function groupForAction(
  changes: readonly BreakingChange[],
  scope: IssueBranchScope,
): IssueBranchTarget[] {
  if (scope === 'change') {
    return changes.map((change) => ({ dependency: change.dependency, changes: [change] }));
  }

  const byDependency = new Map<string, BreakingChange[]>();
  for (const change of changes) {
    const list = byDependency.get(change.dependency);
    if (list) list.push(change);
    else byDependency.set(change.dependency, [change]);
  }
  return [...byDependency.entries()].map(([dependency, grouped]) => ({ dependency, changes: grouped }));
}

/**
 * A hidden HTML-comment marker embedded in every issue this feature files,
 * mirroring `codeScanning.createIssuesPerAlert`'s dedup marker
 * (`src/runners/action.ts`). Content-derived from the target's dependency
 * and finding ids, so re-triggering the same action always looks up the
 * same marker and finds the issue it already filed rather than piling up
 * duplicates.
 */
export function issueMarker(target: IssueBranchTarget): string {
  const ids = [...target.changes.map((change) => change.id)].sort().join(',');
  return `drift-issue:${target.dependency}:${ids}`;
}

export interface IssueContent {
  title: string;
  body: string;
  labels: string[];
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

/**
 * GitHub's `createIssue` GraphQL mutation rejects a body over 65536
 * characters outright — no truncation, just a hard failure — and the
 * `gh`-not-available fallback stuffs the same body into an `issues/new`
 * query string, which breaks long before that on URL-length limits. Capped
 * well under both so a package-scope target with dozens of changes degrades
 * to "some changes omitted" instead of failing to file anything at all.
 */
const MAX_BODY_CHARS = 8000;

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function plural(count: number, singular: string, pluralForm: string): string {
  return count === 1 ? singular : pluralForm;
}

/**
 * Wraps every backtick-quoted symbol name in `text` with a markdown link to
 * `url`, mirroring the same helper in `report/sarif.ts` — the evidence for a
 * claim about a symbol belongs right next to it, not off in a separate
 * "sources" section nobody clicks through to.
 */
function linkSymbols(text: string, url: string | undefined): string {
  if (!url) return text;
  return text.replace(/`([^`]+)`/g, (_match, symbol: string) => `[\`${symbol}\`](${url})`);
}

/**
 * GitHub's markdown reads an unescaped `<T>` inside a code span as an
 * unrecognised HTML tag rather than literal text — the same escaping
 * `report/sarif.ts` applies to before/after declaration diffs.
 */
function escapeForCodeSpan(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * One change's worth of issue body, in the same voice as a code-scanning
 * alert (`report/sarif.ts`'s `buildBreakingBlock`): a linked summary,
 * inline-code before/after rather than a fenced block, and remediation
 * capped at a sentence or two — not the full diff and rationale verbatim,
 * which is what let a handful of changes blow past GitHub's body limit.
 */
function changeSection(change: BreakingChange): string {
  const lines = [`**${linkSymbols(change.summary, change.sourceUrl)}**`];

  if (change.before && change.after && change.before !== change.after) {
    lines.push(
      '',
      `- \`${escapeForCodeSpan(truncate(change.before, 300))}\``,
      `+ \`${escapeForCodeSpan(truncate(change.after, 300))}\``,
    );
  }

  lines.push('', truncate(change.remediation, 400));

  if (change.sourceUrl) lines.push('', `Source: ${change.sourceUrl}`);

  return lines.join('\n');
}

/** Deterministic branch name for a target, safe as a git ref component. */
export function branchNameFor(target: IssueBranchTarget): string {
  if (target.changes.length === 1) {
    return `drift/${slugify(target.dependency)}/${slugify(target.changes[0]!.id)}`;
  }
  return `drift/${slugify(target.dependency)}`;
}

/**
 * The issue's title and body for a target, optionally linking to a branch
 * already created for the same finding(s) — the `'both'` action's contract.
 */
export function buildIssueContent(target: IssueBranchTarget, linkedBranch?: string): IssueContent {
  const title =
    target.changes.length === 1
      ? `Drift: ${target.dependency} — ${target.changes[0]!.summary}`
      : `Drift: ${target.dependency} — ${target.changes.length} breaking changes`;

  const intro = `Drift flagged ${target.changes.length === 1 ? 'a breaking change' : `${target.changes.length} breaking changes`} in **${target.dependency}**.`;
  const trailer = [linkedBranch ? `Tracking branch: \`${linkedBranch}\`` : undefined, `<!-- ${issueMarker(target)} -->`]
    .filter((line): line is string => line !== undefined)
    .join('\n\n');

  // Fold in sections until the next one would breach the budget, then note
  // how many were left out rather than let the whole issue fail to file —
  // reserving room for `trailer`, which must survive (it carries the dedup
  // marker every future run depends on) even when every change doesn't.
  const budget = MAX_BODY_CHARS - intro.length - trailer.length - 20;
  const included: string[] = [];
  let used = 0;
  let omitted = 0;
  for (const change of target.changes) {
    const section = changeSection(change);
    const cost = section.length + 4;
    if (used + cost > budget && included.length > 0) {
      omitted++;
      continue;
    }
    included.push(section);
    used += cost;
  }

  const bodyParts = [intro, ...included];
  if (omitted > 0) {
    bodyParts.push(`${omitted} more ${plural(omitted, 'change', 'changes')} not shown — see the full report for details.`);
  }
  bodyParts.push(trailer);

  return {
    title,
    body: bodyParts.join('\n\n'),
    labels: ['drift', `drift:${target.dependency}`],
  };
}

/**
 * What the action did, in terms a caller can act on without inspecting an
 * error object. Mirrors `GhPullRequestOutcome`'s discriminated-union shape
 * (`extension/src/gh.ts`): every reason the action could not run is named,
 * so the CLI and the extension can both fail soft — a log line or a
 * dismissable toast, never a thrown error.
 */
export type IssueBranchOutcome =
  | { kind: 'issue'; status: 'created' | 'existing'; number: number; url: string }
  | { kind: 'branch'; status: 'created' | 'existing'; name: string }
  | {
      kind: 'unavailable';
      reason: 'no-git-repo' | 'no-remote' | 'gh-not-installed' | 'gh-not-authenticated' | 'no-token';
    }
  | { kind: 'failed'; message: string };
