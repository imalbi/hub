import { expect, type APIRequestContext, type Page } from './fixtures.ts';
import { SERVER_PORT, SERVER_URL } from './hosts.ts';

/** The request of an agent, on whatever surface shows it: the phone pill, the Deck, the dock. */
/** The time left changes at every run. */
export const timeLeft = (page: Page) => ({ mask: [requestOf(page).getByText(/^\d:\d\d$/)] });

export const requestOf = (page: Page) => page.getByRole('group', { name: 'Richiesta di conferma' });

/** An agent asks over MCP, once the page listens (without a listener the server refuses). Returns the request's id. */
export async function askDanger(pc: APIRequestContext, name = 'system.suspend', input: Record<string, unknown> = {}) {
  let id = '';
  await expect
    .poll(async () => {
      const response = await pc.post(`http://localhost:${SERVER_PORT}/mcp`, {
        headers: { accept: 'application/json, text/event-stream' },
        data: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: { ...input, confirmed: true } },
        },
      });
      const text = JSON.stringify(await response.json());
      id = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/.exec(text)?.[0] ?? '';
      return text;
    })
    .toContain('awaiting confirmation');
  expect(id).not.toBe('');
  return id;
}

/** Another screen answers: the page under test only sees the request go. */
export const denyElsewhere = (pc: APIRequestContext, id: string) =>
  pc.post('/trpc/confirmations.deny', { data: { id }, headers: { 'content-type': 'application/json' } });

export async function systemCalls(pc: APIRequestContext): Promise<string[]> {
  const { calls }: { calls: string[][] } = await (await pc.get(`${SERVER_URL}/__fake/system`)).json();
  return calls.map((call) => call.join(' '));
}
