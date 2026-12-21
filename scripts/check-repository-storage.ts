import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_TEMPLATE_BUNDLE_BYTES, SHA256_PATTERN, TEMPLATE_SLUG_PATTERN } from '../shared/prism-templates.ts';

const MAX_ORDINARY_GIT_FILE_BYTES = 1024 * 1024; // 1 MiB
const CHECKOUT_WARNING_BYTES = 128 * 1024 * 1024; // 128 MiB
const LFS_HEADER = 'version https://git-lfs.github.com/spec/v1';

interface LfsPointerInfo {
  sha256: string;
  bytes: number;
}

export function parseLfsPointer(buf: Buffer): LfsPointerInfo | null {
  if (buf.length < 80 || buf.length > 1024) return null;
  const text = buf.toString('utf8');
  if (!text.startsWith(LFS_HEADER)) return null;
  const oidMatch = /^oid sha256:([a-f0-9]{64})$/m.exec(text);
  const sizeMatch = /^size (\d+)$/m.exec(text);
  if (!oidMatch || !sizeMatch) return null;
  const bytes = Number(sizeMatch[1]);
  if (!Number.isSafeInteger(bytes) || bytes < 0) return null;
  return { sha256: oidMatch[1], bytes };
}

function runGit(cwd: string, args: string[], input?: string): Buffer {
  const result = spawnSync('git', args, {
    cwd,
    input,
    maxBuffer: 256 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr?.toString() || result.error?.message || `git ${args.join(' ')} failed`);
  return result.stdout;
}

export interface StorageCheckResult {
  baseSha: string | null;
  errors: string[];
  warnings: string[];
  gitBytes: number;
  lfsBytes: number;
  lfsFiles: number;
}

export function checkRepositoryStorage(
  cwd: string,
  baseSha?: string,
  options: { finalTreeOnly?: boolean } = {},
): StorageCheckResult {
  if (baseSha) {
    assert(/^[a-f0-9]{40}$/.test(baseSha), `Expected full 40-char base commit SHA, got: ${baseSha}`);
  }
  const errors: string[] = [];
  const warnings: string[] = [];

  const stagedLines = runGit(cwd, ['ls-files', '--stage', '-z'])
    .toString('utf8')
    .split('\0')
    .filter(Boolean);

  const entries = stagedLines.map((line) => {
    const match = /^(\d+) ([a-f0-9]+) 0\t([\s\S]+)$/.exec(line);
    assert(match, `Resolve merge/index conflicts before running storage check: ${line.slice(0, 80)}`);
    return { mode: match[1], oid: match[2], name: match[3] };
  });

  const oids = [...new Set(entries.map((e) => e.oid))];
  const sizes = new Map<string, number>();
  if (oids.length > 0) {
    const batchOut = runGit(cwd, ['cat-file', '--batch-check=%(objectname) %(objectsize)'], `${oids.join('\n')}\n`)
      .toString('utf8')
      .trim()
      .split('\n')
      .filter(Boolean);
    for (const line of batchOut) {
      const [oid, size] = line.split(' ');
      sizes.set(oid, Number(size));
    }
  }

  const filterMap = new Map<string, string>();
  if (entries.length > 0) {
    const attrOut = runGit(
      cwd,
      ['check-attr', '--cached', '-z', '--stdin', 'filter'],
      `${entries.map((e) => e.name).join('\0')}\0`,
    )
      .toString('utf8')
      .split('\0');
    for (let i = 0; i + 2 < attrOut.length; i += 3) {
      filterMap.set(attrOut[i], attrOut[i + 2]);
    }
  }

  const smallOids = oids.filter((oid) => (sizes.get(oid) ?? 0) <= 1024);
  const smallContents = new Map<string, Buffer>();
  if (smallOids.length > 0) {
    const raw = runGit(cwd, ['cat-file', '--batch'], `${smallOids.join('\n')}\n`);
    let offset = 0;
    for (const oid of smallOids) {
      const nl = raw.indexOf(10, offset);
      if (nl === -1) break;
      const size = sizes.get(oid) ?? 0;
      smallContents.set(oid, raw.subarray(nl + 1, nl + 1 + size));
      offset = nl + 1 + size + 1;
    }
  }

  const changed = new Set<string>(
    runGit(cwd, ['diff', '--cached', '--name-only', '-z', '--diff-filter=AM', ...(baseSha ? [baseSha] : [])])
      .toString('utf8')
      .split('\0')
      .filter(Boolean),
  );

  // Also include committed changes between baseSha and HEAD if baseSha is supplied
  if (baseSha) {
    const committedChanged = runGit(cwd, ['diff', '--name-only', '-z', '--diff-filter=AM', `${baseSha}..HEAD`])
      .toString('utf8')
      .split('\0')
      .filter(Boolean);
    for (const f of committedChanged) changed.add(f);
  }

  let gitBytes = 0;
  let lfsBytes = 0;
  let lfsFiles = 0;

  for (const entry of entries) {
    const size = sizes.get(entry.oid) ?? 0;
    gitBytes += size;
    const isLfsAttr = filterMap.get(entry.name) === 'lfs';
    const smallBuf = smallContents.get(entry.oid);
    const pointer = smallBuf ? parseLfsPointer(smallBuf) : null;

    if (/(?:^|\/)node_modules(?:\/|$)/.test(entry.name)) {
      errors.push(
        `${entry.name}: tracked node_modules entry (mode ${entry.mode}) must never be committed to Git. Remove it with git rm.`,
      );
    }

    if (entry.mode === '120000') {
      const target = (smallBuf ? smallBuf.toString('utf8') : runGit(cwd, ['cat-file', '-p', entry.oid]).toString('utf8')).trim();
      if (/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(target)) {
        errors.push(
          `${entry.name}: tracked symlink points to host-specific absolute path "${target}". Remove it from Git.`,
        );
      }
    }

    if (size > MAX_ORDINARY_GIT_FILE_BYTES && changed.has(entry.name) && !pointer) {
      errors.push(
        `${entry.name}: ordinary Git file is ${(size / (1024 * 1024)).toFixed(2)} MiB (limit 1 MiB). Put large media/bundles in Git LFS or offload to R2.`,
      );
    }

    // An attributes-only change can break checkout of an unchanged blob of any size.
    if (pointer) {
      if (!isLfsAttr) {
        errors.push(`${entry.name}: LFS pointer missing filter=lfs in .gitattributes`);
      }
      if (pointer.bytes > MAX_TEMPLATE_BUNDLE_BYTES) {
        errors.push(
          `${entry.name}: LFS file is ${(pointer.bytes / (1024 * 1024)).toFixed(2)} MiB (limit 50 MiB for Prism & R2 delivery).`,
        );
      }
      lfsBytes += pointer.bytes;
      lfsFiles += 1;
    } else if (isLfsAttr) {
      errors.push(`${entry.name}: matches filter=lfs in .gitattributes but was committed as raw Git blob instead of an LFS pointer.`);
    }
  }

  if (gitBytes > CHECKOUT_WARNING_BYTES) {
    warnings.push(
      `Ordinary Git checkout is ${(gitBytes / (1024 * 1024)).toFixed(2)} MiB (advisory target <= 128 MiB). Offload media to R2.`,
    );
  }

  // Audit newly introduced commit blobs since baseSha so deleted-later huge blobs cannot sneak into Git history
  if (baseSha && !options.finalTreeOnly) {
    const newObjs = runGit(cwd, ['rev-list', '--objects', 'HEAD', '--not', baseSha])
      .toString('utf8')
      .trim()
      .split('\n')
      .filter(Boolean);
    if (newObjs.length > 0) {
      const objShas = newObjs.map((line) => line.split(' ')[0]);
      const meta = runGit(
        cwd,
        ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'],
        `${objShas.join('\n')}\n`,
      )
        .toString('utf8')
        .trim()
        .split('\n')
        .filter(Boolean);
      const pathBySha = new Map<string, string>();
      for (const line of newObjs) {
        const sp = line.indexOf(' ');
        if (sp > 0) pathBySha.set(line.slice(0, sp), line.slice(sp + 1));
      }
      for (const line of meta) {
        const [oid, type, rawSize] = line.split(' ');
        const size = Number(rawSize);
        if (type === 'blob' && size > MAX_ORDINARY_GIT_FILE_BYTES) {
          const p = pathBySha.get(oid) || oid;
          errors.push(
            `History blob ${p} (${oid.slice(0, 10)}): newly introduced ordinary Git file exceeds 1 MiB (${(size / (1024 * 1024)).toFixed(2)} MiB). Rewrite commit to use Git LFS.`,
          );
        }
      }
    }
  }

  // Validate templates/workflow-downloads.json if present
  const indexPath = path.join(cwd, 'templates', 'workflow-downloads.json');
  if (existsSync(indexPath)) {
    try {
      const parsed = JSON.parse(readFileSync(indexPath, 'utf8')) as {
        schemaVersion?: number;
        templates?: Record<string, { sha256?: string; bytes?: number }>;
      };
      if (parsed.schemaVersion !== 1 || !parsed.templates || typeof parsed.templates !== 'object') {
        errors.push('templates/workflow-downloads.json: invalid schemaVersion or templates map');
      } else {
        for (const [id, lock] of Object.entries(parsed.templates)) {
          if (!TEMPLATE_SLUG_PATTERN.test(id)) {
            errors.push(`templates/workflow-downloads.json: invalid template slug "${id}"`);
          }
          if (!lock || typeof lock.sha256 !== 'string' || !SHA256_PATTERN.test(lock.sha256)) {
            errors.push(`templates/workflow-downloads.json: invalid sha256 for "${id}"`);
          }
          if (
            typeof lock?.bytes !== 'number' ||
            !Number.isSafeInteger(lock.bytes) ||
            lock.bytes <= 0 ||
            lock.bytes > MAX_TEMPLATE_BUNDLE_BYTES
          ) {
            errors.push(`templates/workflow-downloads.json: invalid byte length for "${id}"`);
          }
          const hasBundleFiles = entries.some((e) => e.name.startsWith(`templates/workflows/${id}/bundle/`));
          if (hasBundleFiles) {
            errors.push(
              `templates/workflows/${id}/bundle/: template is already pinned in workflow-downloads.json and must not keep duplicate bundle files in Git.`,
            );
          }
        }
      }
    } catch (err) {
      errors.push(`templates/workflow-downloads.json: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { baseSha: baseSha ?? null, errors, warnings, gitBytes, lfsBytes, lfsFiles };
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const args = process.argv.slice(2);
  const finalTreeOnly = args.includes('--final-tree');
  const positional = args.filter((a) => a !== '--final-tree');
  const rawBase = (positional[0] || process.env.BASE_SHA || process.env.STORAGE_CHECK_BASE_REF || '').trim();
  const baseSha = rawBase && !/^0+$/.test(rawBase) ? rawBase : undefined;
  const result = checkRepositoryStorage(process.cwd(), baseSha, { finalTreeOnly });
  console.log(JSON.stringify(result, null, 2));
  if (result.errors.length > 0) {
    process.exitCode = 1;
  }
}
