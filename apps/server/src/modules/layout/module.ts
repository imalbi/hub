import { defineModule } from '../../core/module.ts';
import { createLayoutRouter, builtinZones } from './router.ts';

export const layoutModule = defineModule({
  name: 'layout',
  benefit: 'la disposizione dei widget di Panoramica salvata a modo tuo',
  zones: builtinZones,
  create() {
    return { router: createLayoutRouter() };
  },
});
