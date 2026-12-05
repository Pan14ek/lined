import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKEND_DIR, PROTOCOL, REPO_DIR } from './task03-config.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CHECKSTYLE_VERSION = '10.20.0';
export const COMPLEXITY_SCOPE = [
  'src/main/java/io/backend/lined/event/service/EventConflictAnalyzer.java',
  'src/main/java/io/backend/lined/event/service/EventServiceImpl.java',
];
export const COMPLEXITY_COUNTING_OPTIONS = {
  max: 0,
  switchBlockAsSingleDecisionPoint: false,
  decisionTokens: [
    'LITERAL_WHILE',
    'LITERAL_DO',
    'LITERAL_FOR',
    'LITERAL_IF',
    'LITERAL_SWITCH',
    'LITERAL_CASE',
    'LITERAL_CATCH',
    'QUESTION',
    'LAND',
    'LOR',
  ],
  analyzedDeclarations: ['METHOD_DEF'],
};

function decodeXml(value) {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function parseAttributes(source) {
  const attributes = {};
  for (const match of source.matchAll(/([A-Za-z][\w-]*)="([^"]*)"/g)) {
    attributes[match[1]] = decodeXml(match[2]);
  }
  return attributes;
}

function classNameFromSource(source) {
  return source.match(/\b(?:class|record)\s+([A-Za-z_$][\w$]*)/)?.[1] ?? null;
}

function parseDeclarationAtLine(lines, startLine) {
  const snippet = lines.slice(startLine, Math.min(lines.length, startLine + 40)).join('\n');
  const cleaned = snippet
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/@[A-Za-z_$][\w$.]*(?:\s*\([^)]*\))?/g, ' ');
  const openingBrace = cleaned.indexOf('{');
  const header = openingBrace < 0 ? cleaned : cleaned.slice(0, openingBrace);
  const openingParen = header.indexOf('(');
  if (openingParen < 0) {
    const line = lines[startLine]?.trim() ?? '';
    return /^(?:static\s*)?\{/.test(line)
      ? { declaration: { kind: 'initializer' }, endLine: startLine }
      : { declaration: { kind: 'unmatched' }, endLine: null };
  }

  const beforeParameters = header.slice(0, openingParen);
  const nameMatch = beforeParameters.match(/([A-Za-z_$][\w$]*)\s*$/);
  if (!nameMatch) {
    return { declaration: { kind: 'unmatched' }, endLine: null };
  }

  const prefix = beforeParameters.slice(0, nameMatch.index)
    .replace(/\b(public|protected|private|static|abstract|final|synchronized|native|default|strictfp)\b/g, ' ')
    .trim();
  if (!prefix) {
    return {
      declaration: { kind: 'constructor', name: nameMatch[1] },
      endLine: startLine + (openingBrace < 0 ? 0 : cleaned.slice(0, openingBrace).split('\n').length - 1),
    };
  }

  let depth = 1;
  let closingParen = -1;
  for (let index = openingParen + 1; index < header.length; index += 1) {
    if (header[index] === '(') {
      depth += 1;
    } else if (header[index] === ')') {
      depth -= 1;
      if (depth === 0) {
        closingParen = index;
        break;
      }
    }
  }
  if (closingParen < 0) {
    return { declaration: { kind: 'unmatched' }, endLine: null };
  }

  const parameters = header.slice(openingParen + 1, closingParen)
    .replace(/\s+/g, ' ')
    .trim();
  return {
    declaration: {
      kind: 'method',
      name: nameMatch[1],
      signature: `${nameMatch[1]}(${parameters})`,
    },
    endLine: startLine + (openingBrace < 0 ? 0 : cleaned.slice(0, openingBrace).split('\n').length - 1),
  };
}

function declarationHeaderAtLine(source, lineNumber) {
  const lines = source.split(/\r?\n/);
  const targetLine = Math.max(0, lineNumber - 1);
  if (/^(?:static\s*)?\{/.test(lines[targetLine]?.trim() ?? '')) {
    return { kind: 'initializer' };
  }
  const firstCandidateLine = Math.max(0, targetLine - 40);
  for (let candidateLine = targetLine; candidateLine >= firstCandidateLine; candidateLine -= 1) {
    const parsed = parseDeclarationAtLine(lines, candidateLine);
    if (parsed.declaration.kind !== 'unmatched'
      && parsed.endLine !== null
      && parsed.endLine >= targetLine) {
      return parsed.declaration;
    }
  }
  return { kind: 'unmatched' };
}

function resolveSource(reportPath, sources) {
  const normalized = reportPath.replaceAll('\\', '/');
  const exact = sources.find((source) => normalized === source.localPath.replaceAll('\\', '/'));
  return exact ?? sources.find((source) => {
    const candidate = source.localPath.replaceAll('\\', '/');
    return normalized === candidate || normalized.endsWith(`/${source.scopePath}`);
  });
}

export function parseCheckstyleXml(xml, sources) {
  const methods = [];
  const excluded = [];
  const issues = [];

  for (const fileMatch of xml.matchAll(/<file\b([^>]*)>([\s\S]*?)<\/file>/g)) {
    const fileAttributes = parseAttributes(fileMatch[1]);
    for (const match of fileMatch[2].matchAll(/<error\b([^>]*?)\/>/g)) {
      const attributes = parseAttributes(match[1]);
      const filePath = attributes.file ?? fileAttributes.name ?? '';
      const source = resolveSource(filePath, sources);
      const checkName = attributes.source ?? '';
      const line = Number(attributes.line);
      const complexityMatch = attributes.message?.match(/Cyclomatic Complexity is (\d+) \(max allowed is 0\)/);

      if (!source || !checkName.endsWith('.CyclomaticComplexityCheck') || !complexityMatch) {
        issues.push({ file: filePath || null, line: Number.isFinite(line) ? line : null, message: attributes.message ?? 'Unrecognized Checkstyle XML error.' });
        continue;
      }

      const declaration = declarationHeaderAtLine(source.sourceText, line);
      if (declaration.kind === 'constructor'
        || declaration.kind === 'initializer'
        || declaration.name === classNameFromSource(source.sourceText)) {
        excluded.push({
          source_file: source.scopePath,
          source_commit_sha: source.commitSha,
          line,
          declaration_kind: declaration.kind,
        });
        continue;
      }
      if (declaration.kind !== 'method') {
        issues.push({ file: source.scopePath, line, message: 'Could not associate a complexity result with a method declaration.' });
        continue;
      }

      methods.push({
        source_file: source.scopePath,
        source_commit_sha: source.commitSha,
        source_sha256: source.sha256,
        method_name: declaration.name,
        method_signature: declaration.signature,
        line,
        complexity: Number(complexityMatch[1]),
      });
    }
  }

  if (issues.length > 0) {
    throw new Error(`Checkstyle complexity report could not be fully mapped: ${JSON.stringify(issues)}`);
  }
  return { methods, excluded_declarations: excluded };
}

function findJava21Home() {
  if (process.env.JAVA_HOME) {
    const javaPath = path.join(process.env.JAVA_HOME, 'bin', 'java');
    const version = spawnSync(javaPath, ['-version'], { encoding: 'utf8' });
    const versionText = `${version.stdout ?? ''}\n${version.stderr ?? ''}`;
    if (/version "21(?:\.|"|\s)/.test(versionText)) {
      return process.env.JAVA_HOME;
    }
  }
  if (process.platform !== 'darwin') {
    return null;
  }
  const lookup = spawnSync('/usr/libexec/java_home', ['-v', '21'], { encoding: 'utf8' });
  return lookup.status === 0 ? lookup.stdout.trim() : null;
}

export function runCheckstyle(sourceFiles, reportPath, options = {}) {
  const harnessDir = options.harnessDir ?? path.resolve(HERE, '..', '..');
  const gradleProjectDir = path.join(harnessDir, 'metrics', 'checkstyle');
  const gradleWrapper = path.join(BACKEND_DIR, 'gradlew');
  const environment = { ...process.env };
  environment.GRADLE_USER_HOME ??= path.join(os.tmpdir(), 'lined-task04-gradle-home');
  fs.mkdirSync(environment.GRADLE_USER_HOME, { recursive: true });
  const javaHome = findJava21Home();
  if (javaHome) {
    environment.JAVA_HOME = javaHome;
    environment.PATH = `${path.join(javaHome, 'bin')}${path.delimiter}${environment.PATH ?? ''}`;
  }

  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  const result = spawnSync(gradleWrapper, [
    '-p', gradleProjectDir,
    '--project-cache-dir', path.join(environment.GRADLE_USER_HOME, 'project-cache'),
    'measureArchitectureComplexity',
    '--no-daemon',
    `-PsourceFiles=${sourceFiles.join(path.delimiter)}`,
    `-PreportFile=${reportPath}`,
  ], {
    cwd: BACKEND_DIR,
    env: environment,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    const details = [result.stdout, result.stderr, result.error?.message].filter(Boolean).join('\n');
    throw new Error(`Measurement-only Checkstyle task failed.${details ? `\n${details}` : ''}`);
  }
  if (!fs.existsSync(reportPath)) {
    throw new Error('Measurement-only Checkstyle task did not create its XML report.');
  }
  return { stdout: result.stdout, stderr: result.stderr, reportPath };
}

function sourceSnapshot(commitSha, scopePath, state, scratchDir) {
  const gitPath = `backend/lined/${scopePath}`;
  const sourceText = execFileSync('git', ['show', `${commitSha}:${gitPath}`], {
    cwd: REPO_DIR,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
  const localPath = path.join(scratchDir, state, gitPath);
  fs.mkdirSync(path.dirname(localPath), { recursive: true });
  fs.writeFileSync(localPath, sourceText, 'utf8');
  return {
    state,
    commitSha,
    scopePath,
    localPath,
    sourceText,
    sha256: createHash('sha256').update(sourceText).digest('hex'),
  };
}

export async function measureSourceTexts(sourceTexts, options = {}) {
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lined-task04-checkstyle-'));
  const reportPath = path.join(scratchDir, 'checkstyle.xml');
  const sources = sourceTexts.map((source, index) => {
    const scopePath = source.scopePath ?? source.sourcePath ?? `Synthetic${index}.java`;
    const localPath = path.join(scratchDir, source.state ?? 'SYNTHETIC', scopePath);
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    fs.writeFileSync(localPath, source.sourceText, 'utf8');
    return {
      state: source.state ?? 'SYNTHETIC',
      commitSha: source.commitSha ?? null,
      scopePath,
      localPath,
      sourceText: source.sourceText,
      sha256: createHash('sha256').update(source.sourceText).digest('hex'),
    };
  });

  try {
    runCheckstyle(sources.map((source) => source.localPath), reportPath, options);
    return parseCheckstyleXml(fs.readFileSync(reportPath, 'utf8'), sources);
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
}

export async function collectStaticComplexity(options = {}) {
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lined-task04-states-'));
  const reportPath = path.join(scratchDir, 'checkstyle.xml');
  const sources = [];
  const states = [];

  try {
    for (const [state, definition] of Object.entries(PROTOCOL.architecture_states)) {
      const stateSources = COMPLEXITY_SCOPE.map((scopePath) => sourceSnapshot(
        definition.commit,
        scopePath,
        state,
        scratchDir,
      ));
      sources.push(...stateSources);
      states.push({ state, source_commit_sha: definition.commit, sourceFiles: stateSources });
    }

    runCheckstyle(sources.map((source) => source.localPath), reportPath, options);
    const parsed = parseCheckstyleXml(fs.readFileSync(reportPath, 'utf8'), sources);
    const stateResults = states.map(({ state, source_commit_sha, sourceFiles }) => {
      const methods = parsed.methods.filter((method) => method.source_commit_sha === source_commit_sha);
      const expectedFiles = sourceFiles.map((source) => source.scopePath);
      const measuredFiles = new Set(methods.map((method) => method.source_file));
      if (expectedFiles.some((file) => !measuredFiles.has(file))) {
        throw new Error(`No method-level complexity results were produced for every scope file in ${state}.`);
      }
      return {
        state,
        state_commit_sha: source_commit_sha,
        x5_complexity: Math.max(...methods.map((method) => method.complexity)),
        method_count: methods.length,
        methods,
        source_provenance: sourceFiles.map((source) => ({
          path: source.scopePath,
          commit_sha: source.commitSha,
          sha256: source.sha256,
        })),
        excluded_constructor_or_initializer_count: parsed.excluded_declarations.filter((item) =>
          item.source_commit_sha === source_commit_sha
        ).length,
      };
    });

    return {
      checkstyle_version: CHECKSTYLE_VERSION,
      checkstyle_config: path.relative(options.harnessDir ?? path.resolve(HERE, '..', '..'), path.join(options.harnessDir ?? path.resolve(HERE, '..', '..'), 'metrics', 'checkstyle-architecture-complexity.xml')),
      counting_options: COMPLEXITY_COUNTING_OPTIONS,
      method_scope: COMPLEXITY_SCOPE,
      states: stateResults,
    };
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
}
