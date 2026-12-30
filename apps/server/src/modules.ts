import { healthModule } from './modules/health/module.ts';
import { audioModule } from './modules/audio/module.ts';
import { mediaModule } from './modules/media/module.ts';
import { layoutModule } from './modules/layout/module.ts';
import { devicesModule } from './modules/devices/module.ts';
import { pairingModule } from './modules/devices/module.ts';
import { pomodoroModule } from './modules/pomodoro/module.ts';
import { systemModule } from './modules/system/module.ts';
import { themeModule } from './modules/theme/module.ts';

import { notesModule } from './modules/notes/module.ts';
import { calendarModule } from './modules/calendar/module.ts';
import { wakeModule } from './modules/wake/module.ts';
import { iaModule } from './modules/ia/module.ts';
import { webModule } from './modules/web/module.ts';

export const publicModules = [
  healthModule,
  audioModule,
  mediaModule,
  layoutModule,
  devicesModule,
  pairingModule,
  pomodoroModule,
  systemModule,
  themeModule,
  notesModule,
  calendarModule,
  wakeModule,
  iaModule,
  webModule,
] as const;
