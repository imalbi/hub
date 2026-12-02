import { defineModule } from '../../core/module.ts';
import { createPomodoroRouter } from './router.ts';
import { createPomodoro } from './live.ts';
import { configSchema } from './config.ts';
export const pomodoroModule = defineModule({
  name: 'pomodoro',
  provides: ['pomodoro-durations'],
  coreDb: true,
  config: configSchema,
  create({ db, run, config, log, focusHistory, capabilities }) {
    const live = createPomodoro(
      db,
      run,
      config,
      (err) => log.error({ err }, 'Pomodoro deadline failed'),
      (tag) => focusHistory.changed(tag),
    );
    capabilities.register('pomodoro-durations', { get: live.durations, subscribe: live.subscribeDurations });
    return { router: createPomodoroRouter(live), close: () => live.close() };
  },
});
