import { describe, expect, it } from 'vitest';
import { taskDependencyGraphHasCycle, taskDraftGraphProblem } from './projects.js';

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

describe('taskDependencyGraphHasCycle', () => {
  it('finds direct and indirect cycles in stored task dependency edges', () => {
    expect(
      taskDependencyGraphHasCycle([
        { taskId: 'build', dependsOnTaskId: 'model' },
        { taskId: 'verify', dependsOnTaskId: 'build' },
      ]),
    ).toBe(false);
    expect(
      taskDependencyGraphHasCycle([
        { taskId: 'build', dependsOnTaskId: 'model' },
        { taskId: 'verify', dependsOnTaskId: 'build' },
        { taskId: 'model', dependsOnTaskId: 'verify' },
      ]),
    ).toBe(true);
    expect(taskDependencyGraphHasCycle([{ taskId: 'self', dependsOnTaskId: 'self' }])).toBe(true);
  });
});
