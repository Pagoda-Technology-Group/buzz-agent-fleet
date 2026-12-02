import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.py');

test('package contains only committed allowlisted files and is reproducible', () => {
  const root = mkdtempSync(join(tmpdir(), 'fleet-package-'));
  const run = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  try {
    run('init', '-q');
    run('config', 'user.name', 'Test');
    run('config', 'user.email', 'test@example.invalid');
    for (const [name, value] of Object.entries({
      'manifest.json': '{"id":"megatech.agent-stats"}',
      'plugin.js': 'export default {};',
      'README.md': 'Readme',
      'NOTES.md': 'Notes',
      'icon.png': 'fixture-icon',
      'LICENSE': 'Apache-2.0',
      'NOTICE': 'Attribution',
    })) {
      writeFileSync(join(root, name), value);
    }
    writeFileSync(join(root, 'secret.txt'), 'not-for-distribution');
    run('add', '.');
    run('commit', '-qm', 'fixture');
    const build = (name) => execFileSync('python3', [SCRIPT, join(root, name)], { cwd: root, stdio: 'pipe' });
    build('one.zip');
    run('config', 'status.showUntrackedFiles', 'no');
    assert.throws(() => build('two.zip')); // Untracked files must still be refused.
    rmSync(join(root, 'one.zip'));
    const out = mkdtempSync(join(tmpdir(), 'fleet-output-'));
    try {
      const a = execFileSync('python3', [SCRIPT, join(out, 'a.zip')], { cwd: root });
      const b = execFileSync('python3', [SCRIPT, join(out, 'b.zip')], { cwd: root });
      assert.equal(a.toString().split(' ')[0], b.toString().split(' ')[0]);
      const listing = execFileSync(
        'python3',
        ['-c', 'import zipfile,sys; print("\\n".join(zipfile.ZipFile(sys.argv[1]).namelist()))', join(out, 'a.zip')],
      ).toString();
      assert.match(listing, /agent-stats\/manifest\.json/);
      assert.match(listing, /agent-stats\/plugin\.js/);
      assert.match(listing, /agent-stats\/icon\.png/);
      assert.match(listing, /agent-stats\/LICENSE/);
      assert.match(listing, /agent-stats\/NOTICE/);
      assert.doesNotMatch(listing, /secret/);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
    writeFileSync(join(root, 'LICENSE'), 'changed');
    assert.throws(() => build('bad.zip'));
    run('checkout', '--', 'LICENSE');
    run('rm', 'LICENSE');
    run('commit', '-qm', 'missing license');
    assert.throws(() => build('bad.zip'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
