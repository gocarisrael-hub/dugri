// @vitest-environment node
//
// enforce_word_box ON THE SETTINGS API: whether a design's calibrated word box
// is a hard limit (generator/config.enforce_word_box). Off (absent) a wrapped
// card may grow down past the box; on, the card shrinks to stay inside it.
// It has to be a real boolean, and a save that does not mention it must leave
// the entry byte-identical, because absent is every shipped design.
import { describe, it, expect, beforeAll } from 'vitest';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(__dirname, '..', '..', 'server');

function scaffold(entry) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dugri-enforcebox-'));
  fs.mkdirSync(path.join(root, 'generator'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'generator', 'themes.json'),
    JSON.stringify(
      {
        seed: {
          slug: 'seed',
          calibrated: true,
          title_style: {
            fill: '#000000',
            outline: '#000000',
            outline_w: 0,
            arch: 0,
            shadow: false,
          },
          ...entry,
        },
      },
      null,
      1
    ) + '\n',
    'utf8'
  );
  return root;
}

describe('enforce_word_box on the settings API', () => {
  let templates;
  beforeAll(() => {
    delete process.env.DATA_DIR;
    delete require.cache[require.resolve(path.join(serverDir, 'templates.js'))];
    templates = require(path.join(serverDir, 'templates.js'));
  });

  const save = (root, patch) => templates.updateTemplateSettings({ root, key: 'seed', patch });
  const read = (root) =>
    JSON.parse(fs.readFileSync(path.join(root, 'generator', 'themes.json'), 'utf8')).seed;

  it('stores the switch the owner turned on', () => {
    const root = scaffold({});
    expect(save(root, { enforce_word_box: true }).error).toBeUndefined();
    expect(read(root).enforce_word_box).toBe(true);
  });

  it('turns it back off: false is stored as false', () => {
    const root = scaffold({ enforce_word_box: true });
    expect(save(root, { enforce_word_box: false }).error).toBeUndefined();
    expect(read(root).enforce_word_box).toBe(false);
  });

  it('leaves a template that never mentions it exactly as it was', () => {
    const root = scaffold({ word_pitch: 27.58 });
    const before = JSON.stringify(read(root));
    expect(save(root, { word_pitch: 27.58 }).error).toBeUndefined();
    expect(JSON.stringify(read(root))).toBe(before);
  });

  it('refuses anything that is not a boolean, and writes nothing', () => {
    for (const bad of ['true', 1, 0, null, {}, []]) {
      const root = scaffold({});
      const res = save(root, { enforce_word_box: bad });
      expect(res.error, JSON.stringify(bad)).toMatch(/enforce_word_box/);
      expect('enforce_word_box' in read(root)).toBe(false);
    }
  });

  it('keeps the other word knobs in the same save', () => {
    const root = scaffold({ word_bold: true, word_pitch: 27.58 });
    expect(save(root, { enforce_word_box: true, word_size: 20.44 }).error).toBeUndefined();
    const after = read(root);
    expect(after.enforce_word_box).toBe(true);
    expect(after.word_size).toBe(20.44);
    expect(after.word_bold).toBe(true);
    expect(after.word_pitch).toBe(27.58);
  });
});

// The bench draws its own fit, so the switch has to reach three places there:
// the save (payload + SAVEABLE), the load (LIVE pre-fills it), and the room the
// wall's fit uses. A switch that only saves is the word_bold bug the other way.
describe('enforce_word_box in the bench', () => {
  const html = fs.readFileSync(
    path.join(__dirname, '..', '..', 'site', 'admin-bench.html'),
    'utf8'
  );

  it('has the switch, pre-filled from the live entry', () => {
    expect(html).toContain('id="wBox"');
    expect(html).toContain("$('wBox').checked = LIVE.enforce_word_box === true;");
  });

  it('sends it and lets the save carry it', () => {
    expect(html).toContain("enforce_word_box: $('wBox').checked,");
    const saveable = html.match(/const SAVEABLE = \[([\s\S]*?)\];/)[1];
    expect(saveable).toContain("'enforce_word_box'");
  });

  it('takes the room from the box when it is on', () => {
    const fn = html.match(/function cardRoom\(key\) \{([\s\S]*?)\n {2}\}/)[1];
    expect(fn).toMatch(/\$\('wBox'\)\.checked\) return \[band\.y0 \* CH, band\.y1 \* CH\]/);
  });

  // #782: inside the box the press lets the rhythm give for a wrap that sets
  // larger. The bench must make the same choice and DRAW it the same way, or
  // the wall shows one-liners where the paper wraps.
  it('takes a free-pitch answer only when it wraps and sets larger', () => {
    const fn = html.match(/function fitCard\(([\s\S]*?)\n {2}\}\n/)[1];
    expect(fn).toContain('let bestF = null;');
    expect(fn).toMatch(
      /if \(bestF && \(best === null \|\| \(bestF\.total > live\.length && bestF\.size > best\.size\)\)\)\s*return bestF;/
    );
  });

  it('draws a free-pitch card at one pitch for every line', () => {
    expect(html).toContain('y += fit.free ? fit.freePitch : fit.step * (j ? tight : 1);');
    expect(html).toContain('free: !!(solved && solved.free),');
  });

  // #785 made /typefit the real press; with the switch on the WALL now draws
  // that answer, and its own fit is only the instant feedback while dragging.
  it('draws the wall from the press only when the switch is on and the answer is current', () => {
    const fn = html.match(/function pressCard\(k, key\) \{([\s\S]*?)\n {2}\}/)[1];
    expect(fn).toContain("if (!$('wBox').checked || !PRESS || !PRESS.d.cards) return null;");
    expect(fn).toContain('if (PRESS.key !== (key || stateKey())) return null;');
    expect(html).toContain(
      'const cfit = pc ? pressFit(wordFit(words, k), pc) : wordFit(words, k);'
    );
  });

  it('asks the press after the paint has written its knobs, and repaints once on a current answer', () => {
    const paint = html.match(/function paint\(\) \{([\s\S]*?)\n {2}\}\n/)[1];
    expect(paint.trim().endsWith("if (typeof askThePress === 'function') askThePress();")).toBe(
      true
    );
    expect(html).toContain("if (d.cards && $('wBox').checked && key === stateKey()) paint();");
    expect(html).toContain('if (PRESS && PRESS.sig === pressSig()) return;');
  });

  it('places each line where the press centred it, without a ceiling ghost', () => {
    expect(html).toContain('if (at) y = at.center + (j - (lines.length - 1) / 2) * at.pitch;');
    const pf = html.match(/function pressFit\(local, pc\) \{([\s\S]*?)\n {2}\}/)[1];
    expect(pf).toContain('heGhost: 0,');
  });
});
