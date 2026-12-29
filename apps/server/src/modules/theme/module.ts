import { defineModule } from '../../core/module.ts';
import { createThemeRouter } from './router.ts';
import { createCaelestiaTheme, createRemoteCaelestiaTheme } from './caelestia.ts';
import { createThemeChoice } from './choice.ts';
import { createCustomThemesLive } from './router.ts';
import { configSchema } from './config.ts';
export const themeModule = defineModule({
  name: 'theme',
  benefit: 'i tuoi temi salvati e la scelta del tema del PC',
  runsOn: 'any',
  coreDb: true,
  config: configSchema,
  create({ db, config, remoteCaelestia }) {
    const customThemes = createCustomThemesLive(db);
    const remote = remoteCaelestia && createRemoteCaelestiaTheme(remoteCaelestia);
    const caelestia = remote ?? createCaelestiaTheme(config.caelestiaScheme);
    return {
      router: createThemeRouter(caelestia, customThemes, createThemeChoice(db, caelestia)),
      ...(remote && { close: remote.close }),
    };
  },
});
