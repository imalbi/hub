import type { PomodoroLive } from './live.ts';
import { z } from 'zod';
import { pomodoroDurationsSchema } from './config.ts';
import { protectedProcedure, router } from '../../core/trpc.ts';

const tagSchema = z.string().min(1).max(160);

export function createPomodoroRouter(pomodoro: PomodoroLive) {
  return router({
    state: protectedProcedure.meta({ fromBar: true }).query(() => pomodoro.state()),
    today: protectedProcedure.query(() => pomodoro.today()),
    onState: protectedProcedure.subscription(({ signal }) => pomodoro.subscribe(signal)),
    start: protectedProcedure
      .meta({ label: 'Avvia Pomodoro', description: 'Start a Pomodoro focus session from idle', fromBar: true })
      .mutation(() => pomodoro.act('start')),
    // Separate from start so "Avvia Pomodoro" runs without a form. Studio and agents call these two.
    startTagged: protectedProcedure
      .meta({
        label: 'Avvia concentrazione con etichetta',
        palette: false,
        description:
          'Start a Pomodoro focus session from idle, counting its minutes under a tag such as study/<plan>/<day>',
      })
      .input(z.object({ tag: tagSchema }))
      .mutation(({ input }) => pomodoro.act('start', input.tag)),
    startFor: protectedProcedure
      .meta({
        label: 'Avvia concentrazione per durata',
        palette: false,
        description:
          'Start a single Pomodoro focus session from idle with a chosen length in minutes without changing saved settings; optionally count its minutes under a tag',
      })
      .input(z.object({ minutes: pomodoroDurationsSchema.shape.focusMinutes, tag: tagSchema.optional() }))
      .mutation(({ input }) => pomodoro.act('start', input.tag, input.minutes)),
    pause: protectedProcedure
      .meta({
        label: 'Metti in pausa Pomodoro',
        description: 'Pause the current Pomodoro phase, preserving its remaining time',
        fromBar: true,
      })
      .mutation(() => pomodoro.act('pause')),
    resume: protectedProcedure
      .meta({ label: 'Riprendi Pomodoro', description: 'Resume the paused Pomodoro phase', fromBar: true })
      .mutation(() => pomodoro.act('resume')),
    skip: protectedProcedure
      .meta({
        label: 'Salta fase Pomodoro',
        description: 'Skip the current Pomodoro phase without marking it completed',
      })
      .mutation(() => pomodoro.act('skip')),
    stop: protectedProcedure
      .meta({
        label: 'Ferma Pomodoro',
        description: 'Stop Pomodoro and return to idle without completing the current phase',
        fromBar: true,
      })
      .mutation(() => pomodoro.act('stop')),
    configure: protectedProcedure
      .meta({
        label: 'Configura Pomodoro',
        description:
          'Set the Pomodoro durations in minutes (longBreakEvery 0 means no long break) and whether a chime plays at the end of a phase; applies from the next phase',
      })
      .input(pomodoroDurationsSchema.extend({ sound: z.boolean() }))
      .mutation(({ input }) => pomodoro.configure(input)),
  });
}
