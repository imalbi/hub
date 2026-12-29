import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { lintTokens } from './lint-tokens.ts';

const script = fileURLToPath(new URL('./lint-tokens.ts', import.meta.url));

void test('G6: lint-tokens detects arbitrary Tailwind values and font-mono without rg, ignoring paraglide and components/ui', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-tokens-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(join(dir, 'src/paraglide'), { recursive: true });
  mkdirSync(join(dir, 'src/components/ui'), { recursive: true });

  writeFileSync(join(dir, 'src/Clean.tsx'), 'export const A = () => <div className="p-md text-label" />;\n');
  writeFileSync(join(dir, 'src/paraglide/gen.tsx'), 'export const G = () => <div className="p-[12px] font-mono" />;\n');
  writeFileSync(
    join(dir, 'src/components/ui/Btn.tsx'),
    'export const U = () => <div className="w-[10px] font-mono" />;\n',
  );

  assert.deepEqual(lintTokens(join(dir, 'src')), []);

  writeFileSync(join(dir, 'src/BadArb.tsx'), 'export const B = () => <div className="p-[12px]" />;\n');
  writeFileSync(join(dir, 'src/BadMono.tsx'), 'export const C = () => <code className="font-mono" />;\n');

  const result = spawnSync(process.execPath, [script, 'src'], {
    cwd: dir,
    encoding: 'utf8',
    // Strip rg from PATH to verify pure-Node execution works on any platform.
    env: { PATH: dirname(process.execPath) },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /BadArb\.tsx:1: arbitrary-value/);
  assert.match(result.stderr, /BadMono\.tsx:1: font-mono/);
  assert.doesNotMatch(result.stderr, /paraglide|components\/ui/);

  writeFileSync(join(dir, 'src/BadArb.tsx'), 'export const B = () => <div className="p-sm" />;\n');
  writeFileSync(join(dir, 'src/BadMono.tsx'), 'export const C = () => <code className="text-code" />;\n');
  const clean = spawnSync(process.execPath, [script, 'src'], {
    cwd: dir,
    encoding: 'utf8',
    env: { PATH: dirname(process.execPath) },
  });
  assert.equal(clean.status, 0, clean.stderr);
});

void test('numeric widths require named tokens, while zero and fractions remain valid', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-tokens-width-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'Widths.tsx');
  writeFileSync(file, '<div className="w-0 w-1/2 w-full w-auto w-library-col w-agenda-tag min-w-0" />;\n');
  mkdirSync(join(dir, 'node_modules/vendor'), { recursive: true });
  writeFileSync(join(dir, 'node_modules/vendor/UI.tsx'), '<div className="w-64" />;\n');
  assert.deepEqual(lintTokens(dir), []);
  for (const width of ['w-64', 'md:w-20', 'w-0.5']) {
    writeFileSync(file, `<div className="${width}" />;\n`);
    assert.deepEqual(
      lintTokens(dir).map((v) => v.rule),
      ['numeric-width'],
      width,
    );
  }
});

void test('a hand-written uppercase class is refused, the word in text is not', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-tokens-caps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'Caps.tsx');
  writeFileSync(
    file,
    [
      'const initial = name.toUpperCase();',
      '// only uppercase letters',
      "void test('accept only two uppercase letters', () => {});",
      '<p className="text-caps">Two uppercase letters</p>;',
      '  only uppercase letters here',
      '',
    ].join('\n'),
  );
  mkdirSync(join(dir, 'components/ui'), { recursive: true });
  writeFileSync(join(dir, 'components/ui/Log.tsx'), '<span className="uppercase" />;\n');
  assert.deepEqual(lintTokens(dir), []);
  for (const line of [
    '<h2 className="text-caption uppercase" />;',
    '<span className="uppercase" />;',
    '<span className="flex md:uppercase" />;',
    "const tone = sr ? 'sr-only' : 'text-caption uppercase';",
    '<span className={`w-xl uppercase ${tone}`} />;',
  ]) {
    writeFileSync(file, `${line}\n`);
    assert.deepEqual(
      lintTokens(dir).map((v) => v.rule),
      ['uppercase'],
      line,
    );
  }
});

void test('a text field drawn by hand is refused with the component to use, other inputs and a stated reason pass', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-lint-fields-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'components/ui'), { recursive: true });
  writeFileSync(join(dir, 'components/ui/Input.tsx'), '<input />;\n');
  const file = join(dir, 'Form.tsx');
  for (const allowed of [
    '<Input type="time" />',
    '<input type="radio" />',
    '<input\n  onChange={() => pick()}\n  type="file"\n/>',
    '// raw-field: edits the card in place\n<textarea />',
    '<input // raw-field: the pill is the field\n/>',
    '// never a bare <input> here',
  ]) {
    writeFileSync(file, `${allowed}\n`);
    assert.deepEqual(lintTokens(dir), [], allowed);
  }
  for (const [refused, help] of [
    ['<input />', 'use Input'],
    ['<input\n  onChange={(e) => set(e)}\n  type="time"\n/>', 'use Input'],
    ['<textarea rows={2} />', 'use Textarea'],
    ['<select>', 'use Select'],
    ['// raw-field:\n<input />', 'use Input'],
  ] as const) {
    writeFileSync(file, `${refused}\n`);
    const found = lintTokens(dir);
    assert.deepEqual(
      found.map((v) => v.rule),
      ['raw-field'],
      refused,
    );
    assert.ok(found[0]?.text.includes(help), refused);
  }
});

void test('a pill button drawn by hand is refused, other buttons and a stated reason pass', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-lint-buttons-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'components/ui'), { recursive: true });
  writeFileSync(join(dir, 'components/ui/button.tsx'), '<button className="rounded-full" />;\n');
  const file = join(dir, 'Page.tsx');
  for (const allowed of [
    '<Button className="rounded-full" />',
    '<button className="rounded-lg" />',
    '<button type="button" />\n<span className="rounded-full" />',
    '{/* raw-button: a map hit area */}\n<button className="rounded-full" />',
    '<button\n  // raw-button: a dock chip\n  className="rounded-full"\n/>',
    '// never a bare <button className="rounded-full"> here',
  ]) {
    writeFileSync(file, `${allowed}\n`);
    assert.deepEqual(lintTokens(dir), [], allowed);
  }
  for (const refused of [
    '<button className="rounded-full" />',
    '<button\n  onClick={() => go()}\n  className={`rounded-full ${on}`}\n>',
    '// raw-button:\n<button className="rounded-full" />',
  ]) {
    writeFileSync(file, `${refused}\n`);
    assert.deepEqual(
      lintTokens(dir).map((v) => v.rule),
      ['raw-button'],
      refused,
    );
  }
});

void test('a pill class that comes from a constant, local or imported, is refused too', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-lint-constants-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, 'styles.ts'),
    [
      "const base = 'inline-flex rounded-full';",
      'export const chip: string = `${base} px-sm`;',
      "export const card = 'rounded-lg';",
      '',
    ].join('\n'),
  );
  const file = join(dir, 'Page.tsx');
  const pill = "const pill =\n  'flex rounded-full border';\n";
  for (const [refused, name] of [
    [`${pill}<button className={pill} />;`, 'pill'],
    [`${pill}const wide = \`\${pill} w-full\`;\n<button className={wide} />;`, 'wide'],
    [`${pill}const wide = pill + ' w-full';\n<button className={wide} />;`, 'wide'],
    [`${pill}<button\n  onClick={() => go()}\n  className={\`\${pill} \${on ? 'a' : 'b'}\`}\n/>;`, 'pill'],
    [`${pill}<button className={on ? pill : 'rounded-lg'} />;`, 'pill'],
    [
      `function A() {\n  const tone = on\n    ? 'rounded-full'\n    : '';\n  return <button className={tone} />;\n}`,
      'tone',
    ],
    ["import { chip } from './styles';\n<button className={chip} />;", 'chip'],
    ["import { card, chip as tag } from './styles.ts';\n<button className={`${tag} ${card}`} />;", 'tag'],
  ] as const) {
    writeFileSync(file, `${refused}\n`);
    const found = lintTokens(dir);
    assert.deepEqual(
      found.map((v) => v.rule),
      ['raw-button'],
      refused,
    );
    assert.ok(found[0]?.text.includes(`from ${name})`), refused);
  }
  for (const allowed of [
    "const row = 'flex rounded-lg';\n<button className={row} />;",
    "import { card } from './styles';\n<button className={card} />;",
    `${pill}<button className="pill" />;`,
    `${pill}<button className={\`pill \${sizes.pill}\`} />;`,
    `${pill}<span className={pill} />;`,
    `${pill}// raw-button: a dock chip\n<button className={pill} />;`,
    `${pill}<button\n  // raw-button: a dock chip\n  className={pill}\n/>;`,
    'const Dot = () => <span className="rounded-full" />;\n<button className={Dot} />;',
  ]) {
    writeFileSync(file, `${allowed}\n`);
    assert.deepEqual(lintTokens(dir), [], allowed);
  }
});

void test('a heading h1 to h3 needs a scale class or sr-only, following constants and expressions', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-lint-titles-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'components/ui'), { recursive: true });
  writeFileSync(join(dir, 'components/ui/Heading.tsx'), '<h2>No scale inside ui</h2>;\n');
  writeFileSync(
    join(dir, 'styles.ts'),
    [
      "const base = 'm-0 text-label';",
      'export const heading: string = `${base} text-muted-foreground`;',
      "export const plain = 'text-muted-foreground';",
      '',
    ].join('\n'),
  );
  const file = join(dir, 'Page.tsx');
  for (const allowed of [
    '<h1 className="text-hero">Title</h1>',
    '<h2 className="text-display">Title</h2>',
    '<h2 className="text-heading">Title</h2>',
    '<h2 className="text-title">Title</h2>',
    '<h3 className="text-body">Title</h3>',
    '<h3 className="text-label">Title</h3>',
    '<h3 className="text-caption">Title</h3>',
    '<h3 className="text-caps">Title</h3>',
    '<h2 className="sr-only">Title</h2>',
    '<h4>Minor</h4>',
    "<h2 className={widget ? 'text-caps text-muted-foreground' : 'text-title'}>Title</h2>",
    "<h2 className={`font-medium ${narrow ? 'text-title' : 'text-heading'}`}>Title</h2>",
    "<h3 className={`text-title ${on ? 'text-foreground' : 'text-muted-foreground'}`}>Title</h3>",
    '<h2 onClick={() => go()} className="text-title">Title</h2>',
    "const h = 'm-0 text-label text-muted-foreground';\n<h3 className={h}>Title</h3>",
    "const h = 'm-0 text-label';\nconst sub = `${h} mt-md`;\n<h3 className={sub}>Title</h3>",
    "const h = 'text-title';\n<h2 className={on ? h : 'text-heading'}>Title</h2>",
    "const h = on ? 'text-title' : 'text-heading';\n<h2 className={h}>Title</h2>",
    "import { heading } from './styles';\n<h3 className={heading}>Title</h3>",
    "import { plain, heading as h } from './styles.ts';\n<h3 className={`${h} ${plain}`}>Title</h3>",
    '// raw-title: styled by parent\n<h2>Title</h2>',
    '<h3\n  // raw-title: inherits text-label from section\n  className="font-semibold"\n>Title</h3>',
    '// never a bare <h2> here',
  ]) {
    writeFileSync(file, `${allowed}\n`);
    assert.deepEqual(lintTokens(dir), [], allowed);
  }
  for (const [refused, tag] of [
    ['<h2>Title</h2>', '<h2>'],
    ['<h1 className="font-semibold">Title</h1>', '<h1>'],
    ['<h3 className="text-muted-foreground">Title</h3>', '<h3>'],
    ['<h2 className="text-title-extra">Title</h2>', '<h2>'],
    ['<h2 className="md:text-title">Title</h2>', '<h2>'],
    ['<h2 className="text-readout">42</h2>', '<h2>'],
    ["const plain = 'text-muted-foreground';\n<h3 className={plain}>Title</h3>", '<h3>'],
    ['const h = \'text-title\';\n<h2 className="h">Title</h2>', '<h2>'],
    ["import { plain } from './styles';\n<h2 className={plain}>Title</h2>", '<h2>'],
    ['// raw-title:\n<h2>Title</h2>', '<h2>'],
    ['<h2 onClick={() => go()}\n  className="font-semibold"\n>Title</h2>', '<h2>'],
  ] as const) {
    writeFileSync(file, `${refused}\n`);
    const found = lintTokens(dir);
    assert.deepEqual(
      found.map((v) => v.rule),
      ['raw-title'],
      refused,
    );
    assert.ok(found[0]?.text.includes(tag), refused);
  }
});
