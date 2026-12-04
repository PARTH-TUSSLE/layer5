import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collectMeasurement,
  formatSummaryMarkdown,
  parseGnuTimeStrict,
  validateSyntheticBench,
} from '../measure-build.mjs';

const sampleTimeOutput = `
\tCommand being timed: "hugo --minify --gc"
\tElapsed (wall clock) time (h:mm:ss or m:ss): 0:12.50
\tMaximum resident set size (kbytes): 262144
\tExit status: 0
`;

test('parseGnuTimeStrict: parses valid GNU time output', () => {
  const res = parseGnuTimeStrict(sampleTimeOutput, 0);
  assert.equal(res.build_seconds, 12.5);
  assert.equal(res.memory_mb, 256);
});

test('parseGnuTimeStrict: rejects empty or missing input', () => {
  assert.throws(() => parseGnuTimeStrict(''), /missing or empty/);
  assert.throws(() => parseGnuTimeStrict(null), /missing or empty/);
});

test('parseGnuTimeStrict: rejects failed build via exitCode or GNU time Exit status', () => {
  assert.throws(() => parseGnuTimeStrict(sampleTimeOutput, 1), /exit code 1/);
  const failedTime = sampleTimeOutput.replace('Exit status: 0', 'Exit status: 2');
  assert.throws(() => parseGnuTimeStrict(failedTime), /exit status 2/);
});

test('collectMeasurement: reads GNU time file and output directory metrics', () => {
  const dir = mkdtempSync(join(tmpdir(), 'measure-build-'));
  try {
    const timeFile = join(dir, 'time.txt');
    const publicDir = join(dir, 'public');
    mkdirSync(join(publicDir, 'about'), { recursive: true });
    writeFileSync(timeFile, sampleTimeOutput);
    writeFileSync(join(publicDir, 'index.html'), '<html>home</html>');
    writeFileSync(join(publicDir, 'about', 'index.html'), '<html>about</html>');

    const res = collectMeasurement({
      timeFile,
      publicDir,
      label: 'Gatsby (master)',
      commitSha: 'abcdef1234567',
      runner: 'ubuntu-24.04',
      scope: 'full site',
      memoryNote: 'largest single process; Gatsby uses workers',
    });

    assert.equal(res.status, 'ok');
    assert.equal(res.html_pages, 2);
    assert.ok(res.size_bytes > 0);
    assert.equal(res.build_seconds, 12.5);
    assert.equal(res.memory_mb, 256);
    assert.equal(res.memory_method, 'gnu-time-max-rss');
    assert.equal(res.memory_note, 'largest single process; Gatsby uses workers');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('collectMeasurement: fails on missing time file, missing public dir, or empty public dir', () => {
  const dir = mkdtempSync(join(tmpdir(), 'measure-missing-'));
  try {
    const timeFile = join(dir, 'time.txt');
    const publicDir = join(dir, 'public');
    assert.throws(() => collectMeasurement({ timeFile, publicDir }), /Missing GNU time output file/);

    writeFileSync(timeFile, sampleTimeOutput);
    assert.throws(() => collectMeasurement({ timeFile, publicDir }), /Missing build output directory/);

    mkdirSync(publicDir, { recursive: true });
    assert.throws(() => collectMeasurement({ timeFile, publicDir }), /No index\.html files found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validateSyntheticBench: enforces gnu-time-max-rss when requested', () => {
  const dir = mkdtempSync(join(tmpdir(), 'measure-bench-'));
  try {
    const benchFile = join(dir, 'result.json');
    assert.throws(() => validateSyntheticBench(benchFile), /Missing benchmark result file/);

    writeFileSync(
      benchFile,
      JSON.stringify({
        pages_in: 1210,
        html_out: 1403,
        size_bytes: 12345678,
        size_mb: 11.77,
        build_seconds: 2.45,
        memory_mb: 120,
        memory_method: 'go-printMemoryUsage-approx',
      })
    );
    assert.throws(
      () => validateSyntheticBench(benchFile, { requireGnuTime: true }),
      /Expected memory_method "gnu-time-max-rss"/
    );

    writeFileSync(
      benchFile,
      JSON.stringify({
        pages_in: 1210,
        html_out: 1403,
        size_bytes: 12345678,
        size_mb: 11.77,
        build_seconds: 2.45,
        memory_mb: 185,
        memory_method: 'gnu-time-max-rss',
      })
    );
    const res = validateSyntheticBench(benchFile, {
      requireGnuTime: true,
      commitSha: '1234567890abcdef',
      runner: 'ubuntu-24.04',
    });
    assert.equal(res.html_pages, 1403);
    assert.equal(res.memory_mb, 185);
    assert.equal(res.memory_method, 'gnu-time-max-rss');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('formatSummaryMarkdown: renders side-by-side table with "not run" for skipped columns', () => {
  const md = formatSummaryMarkdown({
    gatsby: null,
    hugoCold: {
      status: 'ok',
      commit_sha: 'cbaba6804c1c',
      runner: 'ubuntu-24.04',
      scope: 'converted (excl. sistent)',
      html_pages: 1096,
      size_mb: 120.5,
      build_seconds: 95.12,
      memory_mb: 1120,
      memory_method: 'gnu-time-max-rss',
      memory_note: '',
    },
    hugoWarm: {
      status: 'ok',
      commit_sha: 'cbaba6804c1c',
      runner: 'ubuntu-24.04',
      scope: 'converted (excl. sistent)',
      html_pages: 1096,
      size_mb: 120.5,
      build_seconds: 8.4,
      memory_mb: 640,
      memory_method: 'gnu-time-max-rss',
      memory_note: '',
    },
    synthetic: null,
  });

  assert.match(md, /\| Status \| not run \| ok \| ok \| not run \|/);
  assert.match(md, /\| Build time \| not run \| 95\.12 s \| 8\.40 s \| not run \|/);
  assert.match(md, /\| Peak memory \| not run \| 1120 MB \| 640 MB \| not run \|/);
  assert.match(md, /largest single process/);
  assert.match(md, /not like-for-like/);
});
