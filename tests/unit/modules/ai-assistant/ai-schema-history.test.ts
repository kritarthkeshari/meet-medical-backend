import { playgroundSchema } from '../../../../src/modules/ai-assistant/ai.schema';

describe('playground history', () => {
  const turns = (n: number) => Array.from({ length: n }, (_, i) => ({ role: i % 2 ? 'ASSISTANT' : 'USER', content: `turn ${i}` }));

  it('keeps only the newest 20 turns of a long chat instead of rejecting it', () => {
    const parsed = playgroundSchema.parse({ body: { message: 'hello', history: turns(35) } });
    expect(parsed.body.history).toHaveLength(20);
    expect(parsed.body.history[19].content).toBe('turn 34');
  });

  it('cuts an over-long turn instead of rejecting it', () => {
    const parsed = playgroundSchema.parse({ body: { message: 'hi', history: [{ role: 'ASSISTANT', content: 'x'.repeat(5000) }] } });
    expect(parsed.body.history[0].content).toHaveLength(4000);
  });

  it('defaults to no history', () => {
    expect(playgroundSchema.parse({ body: { message: 'hi' } }).body.history).toEqual([]);
  });
});
