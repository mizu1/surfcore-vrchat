import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const gitOptions = { windowsHide: true, timeout: 5000 };

// DSH snapshots the enclosing Git worktree before a tool call. VRChat has no
// file tools, so its dedicated workspace only needs an empty, ignored tree.
export async function isolateVrchatWorkspace(agentsDir) {
  const metadata = path.join(agentsDir, '.git');
  const hasOwnGit = async () => {
    try { await fs.lstat(metadata); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  };
  if (await hasOwnGit()) return false;

  let prefix;
  try {
    const { stdout } = await run('git', ['-C', agentsDir, 'rev-parse', '--show-prefix'], gitOptions);
    prefix = stdout.trim();
  } catch (error) {
    // Missing Git or no worktree means there is no parent snapshot to isolate.
    if (error.code === 'ENOENT' || (error.code === 128 && /not a git repository/i.test(error.stderr))) return false;
    throw error;
  }
  if (!prefix) return false;

  const staging = await fs.mkdtemp(path.join(agentsDir, '.git-init-'));
  try {
    await run('git', ['init', '--quiet', '--template=', staging], gitOptions);
    const stagedGit = path.join(staging, '.git');
    const info = path.join(stagedGit, 'info');
    await fs.mkdir(info, { recursive: true });
    await fs.writeFile(path.join(info, 'exclude'), '*\n');
    // Parent Git must be able to inspect this boundary without failing on an
    // embedded repository with no HEAD. Commit an empty tree with no user data.
    await run('git', [
      '-C', staging,
      '-c', `core.hooksPath=${path.join(stagedGit, 'hooks-disabled')}`,
      'commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'Initialize empty VRChat workspace',
    ], {
      ...gitOptions,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'SurfCore workspace', GIT_AUTHOR_EMAIL: 'workspace@surfcore.invalid',
        GIT_COMMITTER_NAME: 'SurfCore workspace', GIT_COMMITTER_EMAIL: 'workspace@surfcore.invalid',
      },
    });
    if (await hasOwnGit()) return false;
    try { await fs.rename(stagedGit, metadata); }
    catch (error) { if (await hasOwnGit()) return false; throw error; }
    return true;
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}
