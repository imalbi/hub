import { defineModule } from '../../core/module.ts';
import { createPomodoroRouter } from './router.ts';
import { createPomodoro } from './live.ts';
import { configSchema } from './config.ts';
export const pomodoroModule = defineModule({
  name: 'pomodoro',
  benefit: 'il timer di concentrazione a fasi',
  provides: ['pomodoro-durations'],
  coreDb: true,
  config: configSchema,
  create({ db, config, log, focusHistory, capabilities, desktopNotify, showPill }) {
    const live = createPomodoro(
      db,
      desktopNotify,
      config,
      (err) => log.error({ err }, 'Pomodoro deadline failed'),
      (tag) => focusHistory.changed(tag),
      showPill,
    );
    capabilities.register('pomodoro-durations', { get: live.durations, subscribe: live.subscribeDurations });
    return { router: createPomodoroRouter(live), close: () => live.close() };
  },
});
