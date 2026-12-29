import { defineModule } from '../../core/module.ts';
import { createSystemRouter } from './router.ts';
import { createMonitorLive } from './monitor.ts';
import { createPowerLive } from './power.ts';
import { configSchema } from './config.ts';
import { caelestiaReplaced } from './shell.ts';
const definition = defineModule({
  name: 'system',
  benefit: 'blocco, sospensione, spegnimento e monitor del PC',
  runsOn: 'capability:desktop',
  config: configSchema,
  create({ config, run, localEngineMemory }) {
    const monitors = { entries: config.monitors, live: createMonitorLive(run, config.monitors) };
    return { router: createSystemRouter(createPowerLive(config.powerstatDir), monitors, localEngineMemory) };
  },
});

// A getter, set after `defineModule` copies the definition: the missing-program warning follows the change of hands.
export const systemModule = Object.defineProperty(definition, 'tools', {
  get: () => [caelestiaReplaced() ? 'hyprlock' : 'caelestia', 'systemctl', 'hyprctl'],
});
