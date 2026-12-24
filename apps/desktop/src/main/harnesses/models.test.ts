import { describe, expect, it } from 'vitest';
import { parseAntigravityModels, parseDevinModels } from './models.js';

describe('harness model catalog parsers', () => {
  it('flattens Devin families into their selectable variants', () => {
    expect(
      parseDevinModels(
        JSON.stringify({
          families: [
            {
              family_uid: 'swe-2-1',
              slug: 'swe-2.1',
              family_label: 'SWE 2.1',
              variants: [
                { model_uid: 'swe-2-1-medium', label: 'SWE-2.1 Medium' },
                { model_uid: 'swe-2-1-high', label: 'SWE-2.1 High' },
              ],
            },
            { slug: 'adaptive', family_label: 'Adaptive', variants: [] },
          ],
        }),
      ),
    ).toEqual([
      { id: 'swe-2.1', label: 'SWE 2.1' },
      { id: 'swe-2-1-medium', label: 'SWE-2.1 Medium' },
      { id: 'swe-2-1-high', label: 'SWE-2.1 High' },
      { id: 'adaptive', label: 'Adaptive' },
    ]);
  });

  it('reads Antigravity JSON and older line output', () => {
    expect(
      parseAntigravityModels(
        JSON.stringify({
          command: {
            data: {
              models: [
                { id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' },
                { id: 'claude-opus-4-6-thinking', label: 'Claude Opus 4.6 (Thinking)' },
              ],
            },
          },
        }),
      ),
    ).toEqual([
      { id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' },
      { id: 'claude-opus-4-6-thinking', label: 'Claude Opus 4.6 (Thinking)' },
    ]);
    expect(parseAntigravityModels('Available models\ngemini-helium\ngemini-4-hydrogen\n')).toEqual([
      { id: 'gemini-helium', label: 'gemini-helium' },
      { id: 'gemini-4-hydrogen', label: 'gemini-4-hydrogen' },
    ]);
  });
});
