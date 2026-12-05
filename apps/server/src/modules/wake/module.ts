import { defineModule } from '../../core/module.ts';
import { createWakeRouter } from './router.ts';

export const wakeModule = defineModule({
  name: 'wake',
  runsOn: 'any',
  create: ({ wakeTargets = {}, sendUdp }) => ({
    router: createWakeRouter(wakeTargets, sendUdp),
  }),
});
