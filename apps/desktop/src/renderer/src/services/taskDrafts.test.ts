import { describe, expect, it } from 'vitest';
import { seedTaskDrafts, taskTitles } from './taskDrafts';

describe('task draft decomposition text', () => {
  it('turns one proposal line into one title, stripping Markdown list markers', () => {
    expect(
      taskTitles(
        '- [ ] Map the data model\n1. Sketch the import path\n* Add verification\n- Preserve snake_case_names\n\n',
      ),
    ).toEqual([
      'Map the data model',
      'Sketch the import path',
      'Add verification',
      'Preserve snake_case_names',
    ]);
  });

  it('seeds from unchecked checkboxes anywhere in the plan first', () => {
    const seed = seedTaskDrafts(
      [
        '# Goal',
        'Build the importer.',
        '- [x] Already done',
        '- [ ] Map the data model',
        '- [ ] Sketch the import path',
      ].join('\n'),
    );
    expect(seed).toBe('Map the data model\nSketch the import path');
  });

  it('does not seed completed checkboxes when no unchecked tasks remain', () => {
    expect(seedTaskDrafts('## Tasks\n- [x] Already done\n- Not yet checked')).toBe(
      'Not yet checked',
    );
  });

  it('falls back to bullets under a task or implementation heading only', () => {
    const seed = seedTaskDrafts(
      [
        '# Goal',
        '- not a task yet',
        '## Work breakdown',
        '1. Map the data model',
        '- Sketch the import path',
        '## Risks',
        '- not a task either',
      ].join('\n'),
    );
    expect(seed).toBe('Map the data model\nSketch the import path');
  });
});
