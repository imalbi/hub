// Read by both the Vite plugin and `pnpm i18n`, which write the same `src/paraglide`: one shape, so neither rewrites the
// other's files under a running test. Vite's own default (`virtual-modules`) cannot be loaded by Node.
export default {
  // Italian only; Paraglide is here to keep copy out of components, not for translation.
  strategy: ['baseLocale'],
  outputStructure: 'locale-modules',
  emitTsDeclarations: true,
};
