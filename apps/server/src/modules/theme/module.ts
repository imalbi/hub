import { defineModule } from '../../core/module.ts';
import { createThemeRouter } from './router.ts';
import { createCaelestiaTheme, createRemoteCaelestiaTheme } from './caelestia.ts';
import { createCustomThemesLive } from './router.ts';
import { configSchema } from './config.ts';
export const themeModule = defineModule({
  name: 'theme',
  runsOn: 'any',
  coreDb: true,
  config: configSchema,
  create({ db, config, remoteCaelestia }) {
    const customThemes = createCustomThemesLive(db);
    if (remoteCaelestia) {
      const caelestia = createRemoteCaelestiaTheme(remoteCaelestia);
      return { router: createThemeRouter(caelestia, customThemes), close: caelestia.close };
    }
    return { router: createThemeRouter(createCaelestiaTheme(config.caelestiaScheme), customThemes) };
  },
});
