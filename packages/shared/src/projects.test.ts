import { describe, expect, it } from 'vitest';
import { taskDraftGraphProblem } from './projects.js';

describe('taskDraftGraphProblem', () => {
  it('accepts dependencies inside a batch and rejects malformed cycles', () => {
    expect(
      taskDraftGraphProblem([
        { title: 'Model', after: [] },
        { title: 'Import', after: [0] },
        { title: 'Verify', after: [0, 1] },
      ]),
    ).toBeNull();
    expect(taskDraftGraphProblem([{ title: 'Self', after: [0] }])).toContain('itself');
    expect(taskDraftGraphProblem([{ title: 'Outside', after: [1] }])).toContain('outside');
    expect(taskDraftGraphProblem([{ title: 'Outside', after: [-1] }])).toContain('outside');
    expect(
      taskDraftGraphProblem([
        { title: 'One', after: [1] },
        { title: 'Two', after: [0] },
      ]),
    ).toContain('must not cycle');
  });

  it('rejects duplicate dependency positions', () => {
    expect(
      taskDraftGraphProblem([
        { title: 'Base', after: [] },
        { title: 'Follower', after: [0, 0] },
      ]),
    ).toContain('twice');
  });
});
