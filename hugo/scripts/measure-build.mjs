#!/usr/bin/env node
/**
 * Build measurement parser, validator, and CI summary formatter (#8299).
 * Reuses parseGnuTime, countIndexHtml, and dirSizeBytes from ./bench.mjs.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { countIndexHtml, dirSizeBytes, parseGnuTime } from './bench.mjs';

/**
 * Parse GNU `time -v` output and reject missing/empty output or non-zero exit status.
 */
export function parseGnuTimeStrict(text, exitCode) {
  if (typeof text !== 'string' || !text.trim()) {
    throw new Error('GNU time output is missing or empty');
  }
  if (exitCode !== undefined && exitCode !== null && Number(exitCode) !== 0) {
    throw new Error(`Build failed with exit code ${exitCode}`);
  }
  const statusMatch = text.match(/Exit status:\s*(\d+)/i);
  if (statusMatch && Number(statusMatch[1]) !== 0) {
    throw new Error(`Build failed with GNU time exit status ${statusMatch[1]}`);
  }
  return parseGnuTime(text);
}

/**
 * Read GNU time output and built output directory metrics into a measurement record.
 */
export function collectMeasurement({
  timeFile,
  publicDir,
  exitCode,
  label = '',
  commitSha = '',
  runner = '',
  scope = '',
  memoryNote = '',
} = {}) {
  if (!timeFile || !existsSync(timeFile)) {
    throw new Error(`Missing GNU time output file: ${timeFile || '(none)'}`);
  }
  if (!publicDir || !existsSync(publicDir)) {
    throw new Error(`Missing build output directory: ${publicDir || '(none)'}`);
  }
  const text = readFileSync(timeFile, 'utf8');
  const { build_seconds, memory_mb } = parseGnuTimeStrict(text, exitCode);
  const htmlPages = countIndexHtml(publicDir);
  if (htmlPages === 0) {
    throw new Error(`No index.html files found in build output directory: ${publicDir}`);
  }
  const sizeBytes = dirSizeBytes(publicDir);
  const sizeMb = Number((sizeBytes / (1024 * 1024)).toFixed(2));

  return {
    status: 'ok',
    label,
    commit_sha: commitSha,
    runner,
    scope,
    html_pages: htmlPages,
    size_bytes: sizeBytes,
    size_mb: sizeMb,
    build_seconds,
    memory_mb,
    memory_method: 'gnu-time-max-rss',
    memory_note: memoryNote,
  };
}

/**
 * Read and validate `.bench/result.json` produced by `make bench`.
 */
export function validateSyntheticBench(
  benchJsonPath,
  { requireGnuTime = false, commitSha = '', runner = '' } = {}
) {
  if (!benchJsonPath || !existsSync(benchJsonPath)) {
    throw new Error(`Missing benchmark result file: ${benchJsonPath || '(none)'}`);
  }
  const raw = JSON.parse(readFileSync(benchJsonPath, 'utf8'));
  if (requireGnuTime && raw.memory_method !== 'gnu-time-max-rss') {
    throw new Error(`Expected memory_method "gnu-time-max-rss", got "${raw.memory_method}"`);
  }
  if (!Number.isFinite(raw.build_seconds) || !Number.isFinite(raw.html_out) || raw.html_out <= 0) {
    throw new Error(`Invalid synthetic benchmark result in ${benchJsonPath}`);
  }

  return {
    status: 'ok',
    label: 'Hugo (synthetic)',
    commit_sha: commitSha,
    runner,
    scope: `${raw.pages_in} synthetic pages`,
    html_pages: raw.html_out,
    size_bytes: Number.isFinite(raw.size_bytes) ? raw.size_bytes : null,
    size_mb: Number.isFinite(raw.size_mb) ? raw.size_mb : null,
    build_seconds: raw.build_seconds,
    memory_mb: raw.memory_mb,
    memory_method: raw.memory_method,
    memory_note: '',
  };
}

function readOptionalJson(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function formatCell(entry, formatter) {
  if (!entry) return 'not run';
  if (entry.status !== 'ok') return entry.status || 'not run';
  return formatter(entry);
}

function formatSha(sha) {
  if (!sha) return 'not run';
  return `\`${sha.slice(0, 7)}\``;
}

/**
 * Render the side-by-side comparison markdown table for `$GITHUB_STEP_SUMMARY`.
 */
export function formatSummaryMarkdown({ gatsby, hugoCold, hugoWarm, synthetic } = {}) {
  const cols = [gatsby || null, hugoCold || null, hugoWarm || null, synthetic || null];
  const row = (name, fn) => `| ${name} | ${cols.map((c) => formatCell(c, fn)).join(' | ')} |`;

  const lines = [
    '## Build Time & Peak Memory Measurements',
    '',
    '| Metric | Gatsby (`master`) | Hugo (real, cold) | Hugo (real, warm) | Hugo (synthetic) |',
    '|---|---|---|---|---|',
    row('Status', (e) => e.status),
    row('Commit SHA', (e) => (e.commit_sha ? formatSha(e.commit_sha) : 'n/a')),
    row('Runner', (e) => e.runner || 'n/a'),
    row('Scope / exclusions', (e) => e.scope || 'n/a'),
    row('HTML pages (`index.html`)', (e) => e.html_pages.toLocaleString('en-US')),
    row('Output size', (e) => (e.size_mb !== null && e.size_mb !== undefined ? `${e.size_mb.toFixed(2)} MB` : 'n/a')),
    row('Build time', (e) => `${e.build_seconds.toFixed(2)} s`),
    row('Peak memory', (e) => (e.memory_note ? `${e.memory_mb} MB (${e.memory_note})` : `${e.memory_mb} MB`)),
    row('Memory method', (e) => `\`${e.memory_method}\``),
    '',
    '### Method & Caveats',
    '- GNU time `Maximum resident set size` measures the **largest single process**, not the sum of a process tree. Gatsby spawns worker processes, so Gatsby peak RSS reflects only the largest single process.',
    '- Any Hugo real-content run that excludes `sistent` or runs on partially converted content is **not like-for-like** with the full Gatsby site; no speed-up ratio is claimed here.',
  ];

  return lines.join('\n') + '\n';
}

function getFlag(args, flag) {
  const idx = args.indexOf(flag);
  return idx === -1 ? undefined : args[idx + 1];
}

function runCli(argv = process.argv.slice(2)) {
  const cmd = argv[0];
  if (cmd === 'collect') {
    const record = collectMeasurement({
      timeFile: getFlag(argv, '--time-file'),
      publicDir: getFlag(argv, '--public-dir'),
      exitCode: getFlag(argv, '--exit-code'),
      label: getFlag(argv, '--label') || '',
      commitSha: getFlag(argv, '--commit') || '',
      runner: getFlag(argv, '--runner') || '',
      scope: getFlag(argv, '--scope') || '',
      memoryNote: getFlag(argv, '--memory-note') || '',
    });
    const out = getFlag(argv, '--out');
    if (out) {
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
    } else {
      console.log(JSON.stringify(record, null, 2));
    }
    return;
  }

  if (cmd === 'check-bench') {
    const record = validateSyntheticBench(getFlag(argv, '--in'), {
      requireGnuTime: argv.includes('--require-gnu-time'),
      commitSha: getFlag(argv, '--commit') || '',
      runner: getFlag(argv, '--runner') || '',
    });
    const out = getFlag(argv, '--out');
    if (out) {
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, JSON.stringify(record, null, 2) + '\n');
    } else {
      console.log(JSON.stringify(record, null, 2));
    }
    return;
  }

  if (cmd === 'summary') {
    const md = formatSummaryMarkdown({
      gatsby: readOptionalJson(getFlag(argv, '--gatsby')),
      hugoCold: readOptionalJson(getFlag(argv, '--hugo-cold')),
      hugoWarm: readOptionalJson(getFlag(argv, '--hugo-warm')),
      synthetic: readOptionalJson(getFlag(argv, '--synthetic')),
    });
    const out = getFlag(argv, '--out');
    if (out) {
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, md);
    }
    if (argv.includes('--append-summary') && process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
    }
    process.stdout.write(md);
    return;
  }

  console.error('Usage: measure-build.mjs <collect|check-bench|summary> [options]');
  process.exit(1);
}

const isMain = process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
if (isMain) {
  try {
    runCli();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
