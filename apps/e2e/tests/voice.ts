import { expect, type APIRequestContext } from './fixtures.ts';
import { SERVER_URL } from './hosts.ts';

export async function voiceEnabled(pc: APIRequestContext, enabled: boolean) {
  await pc.post(`${SERVER_URL}/__fake/voice`, {
    data: { enabled, missing: false, silence: false, text: 'abbassa il volume', delay: 500 },
  });
  await expect
    .poll(
      async () => {
        try {
          return (await (await pc.get('/trpc/voice.state')).json()).result?.data?.enabled;
        } catch {
          return undefined;
        }
      },
      { timeout: 20000 },
    )
    .toBe(enabled);
}
