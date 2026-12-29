import { defineModule } from '../../core/module.ts';
import { createPairingCodes } from './codes.ts';
import { createPairingRouter } from './pairing-router.ts';
import { devicesRouter } from './router.ts';
export const devicesModule = defineModule({
  name: 'devices',
  benefit: "l'elenco dei dispositivi abbinati e la revoca di quelli che non usi più",
  create: () => ({ router: devicesRouter }),
});
export const pairingModule = defineModule({
  name: 'pairing',
  benefit: "l'abbinamento di nuovi telefoni e computer",
  create: () => ({ router: createPairingRouter(createPairingCodes()) }),
});
