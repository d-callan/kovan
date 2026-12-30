import { git, isAncestor, revParse, snapshotCommit } from '@kovan/git-engine';
import { pushRemote } from '@kovan/runner';

export interface ExperimentPublishResult {
  ok: boolean;
  branch: string;
  /** The commit published to the experiment branch when publishing succeeded. */
  commit: string | null;
  /** Whether previously uncommitted working-tree output was captured by this publish. */
  capturedWork: boolean;
  error: string | null;
}

function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return (text.split('\n').find((line) => line.trim()) ?? text).trim().slice(0, 300);
}

function failure(branch: string, error: string): ExperimentPublishResult {
  return { ok: false, branch, commit: null, capturedWork: false, error };
}

/**
 * Publishes an experiment lane's finished work to its stable experiment branch without forcing
 * over anyone else's output. The lane is idle when this runs. Working-tree output is first
 * captured as a commit with a throwaway index and made the checkout's HEAD; because that commit's
 * tree is exactly the working tree (ignored dependencies excepted), the reset loses no output.
 * The remote branch is then merged normally and HEAD is pushed without force. Conflicts are
 * reported honestly instead of overwriting the other agent's work.
 */
export async function publishExperimentWork(
  root: string,
  branch: string,
): Promise<ExperimentPublishResult> {
  if (!branch.startsWith('experiment/'))
    return failure(branch, `Not an experiment branch: ${branch}`);
  const remote = await pushRemote(root);
  if (!remote) return failure(branch, 'The experiment repository has no push remote here.');

  let capturedWork: boolean;
  try {
    const snapshot = await snapshotCommit(root, 'Kovan experiment work');
    const headTree = (await git(root, ['rev-parse', 'HEAD^{tree}'])).trim();
    capturedWork = headTree !== snapshot.tree;
    if (capturedWork) await git(root, ['reset', '--mixed', snapshot.sha]);
  } catch (error) {
    return failure(branch, `Kovan could not commit the experiment output: ${firstLine(error)}`);
  }

  const remoteBranch = `refs/remotes/${remote}/${branch}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const fetched = await git(
      root,
      ['fetch', '--no-tags', remote, `+refs/heads/${branch}:${remoteBranch}`],
      { timeoutMs: 60_000 },
    )
      .then(() => true)
      .catch(() => false);
    if (fetched) {
      const remoteHead = await revParse(root, remoteBranch);
      if (remoteHead && !(await isAncestor(root, remoteHead, 'HEAD'))) {
        try {
          await git(root, ['merge', '--no-edit', remoteBranch], {
            timeoutMs: 60_000,
            env: {
              GIT_AUTHOR_NAME: 'Kovan',
              GIT_AUTHOR_EMAIL: 'experiments@kovan.local',
              GIT_COMMITTER_NAME: 'Kovan',
              GIT_COMMITTER_EMAIL: 'experiments@kovan.local',
            },
          });
        } catch (error) {
          await git(root, ['merge', '--abort']).catch(() => undefined);
          return failure(
            branch,
            `The experiment branch changed elsewhere and could not be merged cleanly: ${firstLine(error)}`,
          );
        }
      }
    }
    try {
      await git(root, ['push', '--no-verify', remote, `HEAD:refs/heads/${branch}`], {
        timeoutMs: 60_000,
      });
      return {
        ok: true,
        branch,
        commit: await revParse(root, 'HEAD'),
        capturedWork,
        error: null,
      };
    } catch (error) {
      if (attempt === 1)
        return failure(branch, `Kovan could not push the experiment branch: ${firstLine(error)}`);
    }
  }
  return failure(branch, 'Kovan could not push the experiment branch.');
}
