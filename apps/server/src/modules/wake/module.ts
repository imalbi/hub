import { defineModule } from '../../core/module.ts';
import { createWakeRouter } from './router.ts';

export const wakeModule = defineModule({
  name: 'wake',
  benefit: "l'accensione del PC da un altro dispositivo",
  runsOn: 'any',
  create: ({ wakeTargets = {}, sendUdp }) => ({
    router: createWakeRouter(wakeTargets, sendUdp),
  }),
});
