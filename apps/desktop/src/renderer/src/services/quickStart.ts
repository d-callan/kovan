import { setState } from '../store';
import { sendPrompt } from './agent';

/**
 * The start screen's one box. The goal is the first message to the person's explicitly configured
 * agent; multi-agent work is set up deliberately inside a session rather than launched from here.
 */
export async function startFromGoal(goal: string): Promise<'chat' | null> {
  const text = goal.trim();
  if (!text) return null;
  setState({ agentOpen: true });
  return (await sendPrompt(text, [])) ? 'chat' : null;
}
