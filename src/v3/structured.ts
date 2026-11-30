/**
 * V3.0 Structured Source Search & Verified Structural Edit Engine.
 *
 * All writes go through the single V2.1/V2.2 atomic transaction engine
 * (`commitFiles`) as a position-exact unified patch bound to the original Blob
 * SHA. There is no second Git write path.
 *
 * Guarantees enforced here:
 * - expected_matches is real: every matched symbol is edited, ranges must not
 *   overlap, and a partial application is never published.
 * - The syntax check runs on the exact byte-identical text that the patch
 *   produces; the expected new Blob SHA is verified against both the dry_run
 *   preview and the published commit.
 * - A syntax regression is rejected unless the caller explicitly sets
 *   allow_syntax_regression=true, or disables the check with syntax_check=false.
 */
import { createTwoFilesPatch } from "diff";
import { gitBlobSha, textOf, utf8 } from "../v2/bytes";
import { commitFiles } from "../v2/commit";
import { ToolError } from "../v2/errors";
import { GitHub, regular } from "../v2/github";
import { V3_MAX_OUTLINE_BYTES } from "../v2/limits";
import {
  buildLineIndex,
  charIndexFromByteOffset,
  extractFileOutline,
  MAX_DIAGNOSTICS_PER_FILE,
} from "./parser";
import { detectLanguage } from "./queries";
import type { StructuredMatch, SymbolKind, SyntaxDiagnostic } from "./types";

export type EditLineWindow = {
  startLine: number;
  endLine: number;
  lineDelta: number;
};

export type SyntaxRegressionEvaluation = {
  introduced: SyntaxDiagnostic[];
  regression: boolean;
  uncertain: boolean;
  status: "clean" | "regression" | "uncertain";
};

/**
 * Line-shift-aware multiset diagnostic comparison.
 * - Maps surviving pre-existing errors outside edited regions through exact edit line deltas.
 * - Catches newly introduced errors even when an unrelated old error disappears (same or lower total count).
 * - Flags `uncertain` whenever before/after diagnostics hit the per-file diagnostic cap.
 */
export function evaluateSyntaxRegression(
  before: SyntaxDiagnostic[],
  after: SyntaxDiagnostic[],
  edits: EditLineWindow[],
  maxDiagnostics = MAX_DIAGNOSTICS_PER_FILE,
): SyntaxRegressionEvaluation {
  const sortedEdits = [...edits].sort((a, b) => a.startLine - b.startLine);
  const survivingCounts = new Map<string, number>();

  for (const diag of before) {
    const origStart = diag.range.start.line;
    const origEnd = diag.range.end.line;
    let overlapsEdit = false;
    let delta = 0;
    for (const edit of sortedEdits) {
      if (origEnd >= edit.startLine && origStart <= edit.endLine) {
        overlapsEdit = true;
        break;
      }
      if (edit.endLine < origStart) {
        delta += edit.lineDelta;
      }
    }
    if (overlapsEdit) continue;
    const shiftedLine = origStart + delta;
    const key = `${diag.code}@${shiftedLine}:${diag.range.start.column_utf16}`;
    survivingCounts.set(key, (survivingCounts.get(key) ?? 0) + 1);
  }

  const introduced: SyntaxDiagnostic[] = [];
  for (const diag of after) {
    const key = `${diag.code}@${diag.range.start.line}:${diag.range.start.column_utf16}`;
    const remaining = survivingCounts.get(key) ?? 0;
    if (remaining > 0) {
      survivingCounts.set(key, remaining - 1);
    } else {
      introduced.push(diag);
    }
  }

  const uncertain = before.length >= maxDiagnostics || after.length >= maxDiagnostics;
  const regression = introduced.length > 0;
  const status: SyntaxRegressionEvaluation["status"] = regression
    ? "regression"
    : uncertain
      ? "uncertain"
      : "clean";
  return { introduced, regression, uncertain, status };
}

type UploadReader = (id: string) => Promise<Uint8Array<ArrayBuffer>>;

export type StructuredSearchArgs = {
  owner: string;
  repo: string;
  path: string;
  ref?: string;
  symbol_name?: string;
  symbol_kind?: SymbolKind;
  enclosing_scope?: string;
  contains_text?: string;
};

export type StructuredEditArgs = {
  owner: string;
  repo: string;
  branch: string;
  expected_head_sha: string;
  expected_blob_sha: string;
  path: string;
  message: string;
  symbol_name: string;
  symbol_kind?: SymbolKind;
  enclosing_scope?: string;
  replacement_text: string;
  expected_matches?: number;
  dry_run?: boolean;
  syntax_check?: boolean;
  allow_syntax_regression?: boolean;
};

const MAX_TARGETS = 20;

function sliceByUtf8Bytes(rawBytes: Uint8Array, startByte: number, endByte: number): string {
  return textOf(rawBytes.subarray(startByte, endByte));
}

export async function searchStructured(git: GitHub, args: StructuredSearchArgs) {
  const language = detectLanguage(args.path);
  if (!language) {
    throw new ToolError("unsupported_language", "Structured search supports Python, TypeScript/TSX, JavaScript/JSX, and Rust.", {
      path: args.path,
    });
  }
  const snapshot = await git.snapshot(args.ref);
  const file = regular(await snapshot.entry(args.path), args.path);
  const bytes = await git.blob(file.sha, file.size, V3_MAX_OUTLINE_BYTES);
  const text = textOf(bytes);

  const outline = await extractFileOutline({
    path: args.path,
    commit_sha: snapshot.commit,
    blob_sha: file.sha,
    language,
    text,
  });

  const matches: StructuredMatch[] = [];
  for (const sym of outline.symbols) {
    if (args.symbol_name && sym.name !== args.symbol_name && sym.id !== args.symbol_name) continue;
    if (args.symbol_kind && sym.kind !== args.symbol_kind) continue;
    if (args.enclosing_scope !== undefined && (sym.enclosing_scope ?? "") !== args.enclosing_scope) continue;
    const nodeText = sliceByUtf8Bytes(bytes, sym.enclosing_range.start.byte_offset, sym.enclosing_range.end.byte_offset);
    if (args.contains_text && !nodeText.includes(args.contains_text)) continue;
    matches.push({
      index: matches.length,
      path: args.path,
      blob_sha: file.sha,
      symbol_id: sym.id,
      name: sym.name,
      kind: sym.kind,
      enclosing_scope: sym.enclosing_scope,
      signature: sym.signature,
      enclosing_range: sym.enclosing_range,
      preview: nodeText.slice(0, 320),
    });
  }

  return {
    commit_sha: snapshot.commit,
    path: args.path,
    blob_sha: file.sha,
    engine: outline.engine,
    match_count: matches.length,
    matches,
    diagnostics: outline.diagnostics,
    stats: await git.stats(),
  };
}

export async function editStructured(git: GitHub, args: StructuredEditArgs, upload: UploadReader) {
  const language = detectLanguage(args.path);
  if (!language) {
    throw new ToolError("unsupported_language", "Structured edit supports Python, TypeScript/TSX, JavaScript/JSX, and Rust.", {
      path: args.path,
    });
  }
  const expectedMatches = args.expected_matches ?? 1;
  if (expectedMatches > MAX_TARGETS) {
    throw new ToolError("invalid_arguments", `expected_matches is limited to ${MAX_TARGETS} structural targets per commit.`, {
      expected_matches: expectedMatches,
      limit: MAX_TARGETS,
    });
  }

  const currentHead = await git.head(args.branch);
  if (currentHead !== args.expected_head_sha) {
    throw new ToolError("head_conflict", "The branch changed. Read its new head before applying a structured edit.", {
      head_sha: currentHead,
    });
  }
  const snapshot = await git.snapshot(currentHead);
  const file = regular(await snapshot.entry(args.path), args.path);
  if (file.sha !== args.expected_blob_sha) {
    throw new ToolError("blob_conflict", "Destination Blob SHA does not match.", {
      path: args.path,
      actual_blob_sha: file.sha,
    });
  }
  const bytes = await git.blob(file.sha, file.size, V3_MAX_OUTLINE_BYTES);
  const text = textOf(bytes);
  const index = buildLineIndex(text);

  const outline = await extractFileOutline({
    path: args.path,
    commit_sha: snapshot.commit,
    blob_sha: file.sha,
    language,
    text,
  });

  if (outline.truncated) {
    throw new ToolError(
      "outline_truncated",
      "This file exceeds the structural symbol cap, so a unique match cannot be guaranteed; nothing was written. Narrow the edit to a smaller file or a different ref.",
      { path: args.path, blob_sha: file.sha, capped_symbols: outline.symbols.length, limit: 400 },
    );
  }

  const candidates = outline.symbols.filter((sym) => {
    if (sym.name !== args.symbol_name && sym.id !== args.symbol_name) return false;
    if (args.symbol_kind && sym.kind !== args.symbol_kind) return false;
    if (args.enclosing_scope !== undefined && (sym.enclosing_scope ?? "") !== args.enclosing_scope) return false;
    return true;
  });

  if (candidates.length !== expectedMatches) {
    throw new ToolError(
      "structured_match_conflict",
      `Expected ${expectedMatches} structural match(es) for '${args.symbol_name}', found ${candidates.length}. Narrow by symbol_kind or enclosing_scope.`,
      {
        path: args.path,
        blob_sha: file.sha,
        expected_matches: expectedMatches,
        found_matches: candidates.length,
        candidates: candidates.slice(0, 10).map((c) => ({
          id: c.id,
          name: c.name,
          kind: c.kind,
          enclosing_scope: c.enclosing_scope,
          start_line: c.enclosing_range.start.line,
          end_line: c.enclosing_range.end.line,
          signature: c.signature,
        })),
      },
    );
  }

  const ordered = [...candidates].sort(
    (left, right) => left.enclosing_range.start.byte_offset - right.enclosing_range.start.byte_offset,
  );
  for (let position = 1; position < ordered.length; position++) {
    if (ordered[position].enclosing_range.start.byte_offset < ordered[position - 1].enclosing_range.end.byte_offset) {
      throw new ToolError(
        "structured_overlap",
        "Matched symbols overlap. Edit them separately or narrow the match with enclosing_scope.",
        {
          path: args.path,
          first: ordered[position - 1].id,
          second: ordered[position].id,
        },
      );
    }
  }

  // Verify every AST range round-trips through the byte decoder before editing.
  for (const target of ordered) {
    const start = target.enclosing_range.start.byte_offset;
    const end = target.enclosing_range.end.byte_offset;
    if (end <= start || end > bytes.length) {
      throw new ToolError("structured_range_invalid", "A matched symbol has an unusable source range.", {
        path: args.path,
        symbol: target.id,
        start_byte: start,
        end_byte: end,
        blob_bytes: bytes.length,
      });
    }
    const startChar = charIndexFromByteOffset(index, start);
    const endChar = charIndexFromByteOffset(index, end);
    if (text.slice(startChar, endChar) !== sliceByUtf8Bytes(bytes, start, end)) {
      throw new ToolError("structured_range_invalid", "Byte and character offsets disagree for this symbol range.", {
        path: args.path,
        symbol: target.id,
      });
    }
  }

  // Splice from the end so earlier offsets stay valid, and record line deltas for diagnostic diffing.
  const replacementNewlines = (args.replacement_text.match(/\n/g) ?? []).length;
  const editWindows: EditLineWindow[] = ordered.map((target) => {
    const oldLines = target.enclosing_range.end.line - target.enclosing_range.start.line;
    return {
      startLine: target.enclosing_range.start.line,
      endLine: target.enclosing_range.end.line,
      lineDelta: replacementNewlines - oldLines,
    };
  });
  let proposedText = text;
  for (const target of [...ordered].reverse()) {
    const startChar = charIndexFromByteOffset(index, target.enclosing_range.start.byte_offset);
    const endChar = charIndexFromByteOffset(index, target.enclosing_range.end.byte_offset);
    proposedText = proposedText.slice(0, startChar) + args.replacement_text + proposedText.slice(endChar);
  }
  const proposedBytes = utf8.encode(proposedText);
  const expectedNewBlobSha = await gitBlobSha(proposedBytes);

  let syntaxCheckResult: {
    checked: boolean;
    engine: string;
    matches_checked: number;
    before_errors: number;
    after_errors: number;
    status: "clean" | "regression" | "uncertain";
    new_diagnostics: typeof outline.diagnostics;
    accepted: boolean;
    disclaimer: string;
  } | undefined;

  if (args.syntax_check !== false) {
    const afterOutline = await extractFileOutline({
      path: args.path,
      commit_sha: snapshot.commit,
      blob_sha: expectedNewBlobSha,
      language,
      text: proposedText,
    });
    const evaluation = evaluateSyntaxRegression(outline.diagnostics, afterOutline.diagnostics, editWindows);
    const accepted = evaluation.status === "clean" || args.allow_syntax_regression === true;
    syntaxCheckResult = {
      checked: true,
      engine: afterOutline.engine.backend,
      matches_checked: ordered.length,
      before_errors: outline.diagnostics.length,
      after_errors: afterOutline.diagnostics.length,
      status: evaluation.status,
      new_diagnostics: evaluation.introduced.slice(0, 10),
      accepted,
      disclaimer: "Syntax check parses the exact proposed text with the same pinned grammar that will be written. It validates syntax structure only; it does not replace type checking, tests, or runtime verification. Diagnostics are capped at 40 per file.",
    };
    if (!accepted) {
      if (evaluation.status === "uncertain") {
        throw new ToolError(
          "syntax_check_uncertain",
          `Diagnostics hit the ${MAX_DIAGNOSTICS_PER_FILE}-error cap; syntax regression could not be reliably ruled out and nothing was written. Pass allow_syntax_regression=true or syntax_check=false to override.`,
          {
            path: args.path,
            before_errors: outline.diagnostics.length,
            after_errors: afterOutline.diagnostics.length,
            expected_new_blob_sha: expectedNewBlobSha,
          },
        );
      }
      throw new ToolError(
        "syntax_regression",
        `The proposed edit introduces ${evaluation.introduced.length} new syntax error(s); nothing was written. Fix the replacement, pass syntax_check=false, or set allow_syntax_regression=true to override.`,
        {
          path: args.path,
          before_errors: outline.diagnostics.length,
          after_errors: afterOutline.diagnostics.length,
          new_diagnostics: evaluation.introduced.slice(0, 10),
          expected_new_blob_sha: expectedNewBlobSha,
        },
      );
    }
  }

  const patch = createTwoFilesPatch(`a/${args.path}`, `b/${args.path}`, text, proposedText, "", "", { context: 3 });
  const commitResult = await commitFiles(
    git,
    {
      owner: args.owner,
      repo: args.repo,
      branch: args.branch,
      expected_head_sha: args.expected_head_sha,
      message: args.message,
      dry_run: args.dry_run,
      operations: [
        {
          kind: "patch",
          path: args.path,
          expected_blob_sha: args.expected_blob_sha,
          patch,
        },
      ],
    },
    upload,
    { expectedBlobShas: { [args.path]: expectedNewBlobSha } },
  );

  const resultingBlobSha = args.dry_run === true
    ? (commitResult as { files: { new_blob_sha: string | null }[] }).files[0]?.new_blob_sha ?? null
    : (commitResult as { verification: { files: { sha: string | null }[] } }).verification.files[0]?.sha ?? null;

  if (resultingBlobSha !== expectedNewBlobSha) {
    throw new ToolError(
      "blob_sha_mismatch",
      "The transaction produced a different Blob than the text that passed the syntax check.",
      {
        path: args.path,
        expected_new_blob_sha: expectedNewBlobSha,
        actual_new_blob_sha: resultingBlobSha,
        dry_run: args.dry_run === true,
      },
    );
  }

  return {
    target_symbols: ordered.map((target) => ({
      id: target.id,
      name: target.name,
      kind: target.kind,
      enclosing_scope: target.enclosing_scope,
      start_line: target.enclosing_range.start.line,
      end_line: target.enclosing_range.end.line,
      start_byte: target.enclosing_range.start.byte_offset,
      end_byte: target.enclosing_range.end.byte_offset,
    })),
    matches_edited: ordered.length,
    engine: outline.engine,
    expected_new_blob_sha: expectedNewBlobSha,
    new_blob_sha_verified: true,
    ...(syntaxCheckResult ? { syntax_check: syntaxCheckResult } : {}),
    commit: commitResult,
  };
}
