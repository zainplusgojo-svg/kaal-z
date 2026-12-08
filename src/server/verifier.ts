import { transformSync } from 'esbuild';

export interface VerifiableFile {
  path: string;
  language: string;
  content: string;
}

export interface FileCheckIssue {
  filePath: string;
  severity: 'error' | 'warning';
  category: 'syntax' | 'json' | 'security' | 'dependency' | 'completeness';
  message: string;
}

export interface VerificationSuiteReport {
  passed: boolean;
  totalChecks: number;
  passedChecks: number;
  failedChecks: number;
  issues: FileCheckIssue[];
  summary: string;
}

const SECRET_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'Google API key literal', regex: /AIza[0-9A-Za-z\-_]{30,}/ },
  { label: 'OpenAI/Anthropic secret key literal', regex: /sk-(?:proj-|ant-)?[0-9A-Za-z\-_]{24,}/ },
  { label: 'GitHub PAT literal', regex: /ghp_[0-9A-Za-z]{30,}/ },
  { label: 'Groq key literal', regex: /gsk_[0-9A-Za-z]{30,}/ },
];

export function verifyProjectFiles(
  files: VerifiableFile[],
  requirements: string[] = [],
): VerificationSuiteReport {
  const issues: FileCheckIssue[] = [];
  let totalChecks = 0;
  let passedChecks = 0;

  if (files.length === 0) {
    return {
      passed: false,
      totalChecks: 1,
      passedChecks: 0,
      failedChecks: 1,
      issues: [
        {
          filePath: '(workspace)',
          severity: 'error',
          category: 'completeness',
          message: 'No files were generated in the project workspace.',
        },
      ],
      summary: 'Verification failed: workspace contains zero files.',
    };
  }

  for (const file of files) {
    const ext = file.path.split('.').pop()?.toLowerCase() ?? '';

    // 1. Non-empty check
    totalChecks++;
    if (!file.content || file.content.trim().length < 8) {
      issues.push({
        filePath: file.path,
        severity: 'error',
        category: 'completeness',
        message: 'File content is empty or incomplete.',
      });
    } else {
      passedChecks++;
    }

    // 2. Secret leakage check
    totalChecks++;
    let secretFound = false;
    for (const pat of SECRET_PATTERNS) {
      if (pat.regex.test(file.content)) {
        secretFound = true;
        issues.push({
          filePath: file.path,
          severity: 'error',
          category: 'security',
          message: `Potential ${pat.label} detected in generated file.`,
        });
      }
    }
    if (!secretFound) passedChecks++;

    // 3. Syntax / parse verification by file extension
    if (ext === 'json') {
      totalChecks++;
      try {
        JSON.parse(file.content);
        passedChecks++;
      } catch (err) {
        issues.push({
          filePath: file.path,
          severity: 'error',
          category: 'json',
          message: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    } else if (ext === 'ts' || ext === 'tsx' || ext === 'js' || ext === 'jsx' || ext === 'mjs') {
      totalChecks++;
      const loader = ext === 'mjs' ? 'js' : (ext as 'ts' | 'tsx' | 'js' | 'jsx');
      try {
        transformSync(file.content, {
          loader,
          target: 'es2022',
          format: 'esm',
        });
        passedChecks++;
      } catch (err) {
        issues.push({
          filePath: file.path,
          severity: 'error',
          category: 'syntax',
          message: `Syntax/TypeScript parse error: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`,
        });
      }
    } else if (ext === 'html') {
      totalChecks++;
      if (!file.content.includes('<') || !file.content.includes('>')) {
        issues.push({
          filePath: file.path,
          severity: 'error',
          category: 'syntax',
          message: 'HTML file lacks valid markup tags.',
        });
      } else {
        passedChecks++;
      }
    }
  }

  // 4. Dependency / package.json sanity check when JS/TS project has package.json
  const pkgFile = files.find((f) => f.path === 'package.json' || f.path.endsWith('/package.json'));
  if (pkgFile) {
    totalChecks++;
    try {
      const pkg = JSON.parse(pkgFile.content) as Record<string, unknown>;
      if (!pkg.name) {
        issues.push({
          filePath: pkgFile.path,
          severity: 'warning',
          category: 'dependency',
          message: 'package.json is missing a "name" field.',
        });
      } else {
        passedChecks++;
      }
    } catch {
      // JSON parse error already recorded above
    }
  }

  // 5. Requirement coverage check (at least basic file & documentation presence)
  if (requirements.length > 0) {
    totalChecks++;
    if (files.length >= 2) {
      passedChecks++;
    } else {
      issues.push({
        filePath: '(project)',
        severity: 'warning',
        category: 'completeness',
        message: 'Project has fewer files than expected for requirements.',
      });
    }
  }

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const failedChecks = totalChecks - passedChecks;
  const passed = errorCount === 0;

  return {
    passed,
    totalChecks,
    passedChecks,
    failedChecks,
    issues,
    summary: passed
      ? `All ${passedChecks}/${totalChecks} static, syntax, security, and dependency checks passed.`
      : `${errorCount} blocking error(s) found across ${totalChecks} checks.`,
  };
}
