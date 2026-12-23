import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { inflateSync } from "node:zlib";
import type { ExtensionUIContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import { resetCapabilitiesCache, setCapabilities, type ImageProtocol } from "@earendil-works/pi-tui";
import { footerIcon } from "../src/footer-icon.ts";

function graphics(images: ImageProtocol) {
  setCapabilities({ images, trueColor: true, hyperlinks: false });
}

function kitty(t: TestContext) {
  const env = { KITTY_WINDOW_ID: "1", TMUX: undefined, STY: undefined };
  for (const [key, value] of Object.entries(env)) {
    const original = process.env[key];
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  graphics("kitty");
  t.after(resetCapabilitiesCache);
}

function theme(rgb = [12, 34, 56]) {
  return {
    bold: (text: string) => `bold(${text})`,
    fg: (color: ThemeColor, text: string) => `${color}(${text})`,
    getFgAnsi: (_color: ThemeColor) => `\x1b[38;2;${rgb.join(";")}m`,
  } as ExtensionUIContext["theme"];
}

function decode(output: string, columns: number) {
  const match = /^\x1b_G([^;]+);([^\x1b]+)\x1b\\\x1b\[38;2;\d+;\d+;\d+m(\u{10eeee}+)\x1b\[39m$/u.exec(output);
  assert.ok(match, "expected a Kitty image with virtual placement placeholders");
  const header = new URLSearchParams(match[1].replaceAll(",", "&"));
  for (const [key, value] of Object.entries({ U: 1, f: 32, c: columns, r: 1, s: columns * 18, v: 36 })) {
    assert.equal(header.get(key), String(value), `Kitty placement field ${key}`);
  }
  assert.equal([...match[3]].length, columns);
  const rgba = inflateSync(Buffer.from(match[2], "base64"));
  assert.equal(rgba.length, columns * 18 * 36 * 4);
  const alpha = Buffer.from(rgba.filter((_, i) => i % 4 === 3));
  return { rgba, alpha };
}

// Split the 36px frame into its original 4×4 Braille grid. Each enlarged
// dot occupies an 8×8 square with a clear gap before the next one.
function dotSizes(alpha: Buffer) {
  const sizes = Array<number>(16).fill(0);
  for (const [i, value] of alpha.entries()) {
    if (!value) continue;
    const x = i % 36, y = Math.floor(i / 36);
    assert.ok(![8, 17, 18, 27].includes(x) && ![8, 17, 18, 27].includes(y), "gap between dots");
    sizes[Math.floor(y / 9) * 4 + Math.floor(x / 9)]++;
  }
  return sizes.filter(Boolean);
}

test("all twelve Comet frames fit two columns and have three larger, separated dots", t => {
  kitty(t);
  const colors = theme();
  const frames = ["⠈⠉", "⠀⠙", "⠀⠸", "⠀⢰", "⠀⣠", "⢀⣀", "⣀⡀", "⣄⠀", "⡆⠀", "⠇⠀", "⠋⠀", "⠉⠁"];
  const rendered = new Set<string>();
  for (const frame of frames) {
    const { alpha } = decode(footerIcon(colors, "accent", frame), 2);
    assert.deepEqual(dotSizes(alpha), [64, 64, 64], frame);
    rendered.add(alpha.toString("base64"));
  }
  assert.equal(rendered.size, 12, "every frame has a distinct dot layout");
});

test("status glyphs fill one row and use the current theme colour", t => {
  kitty(t);
  const rgb = [12, 34, 56];
  const colors = theme(rgb);
  const statuses = [["∴", "accent", 2], ["◕", "warning", 2], ["✔", "success", 3], ["✘", "error", 2]] as const;
  for (const [glyph, color, columns] of statuses) {
    const { alpha } = decode(footerIcon(colors, color, glyph), columns);
    const width = columns * 18;
    assert.ok(alpha.subarray(0, width).some(Boolean), `${glyph} reaches the top of the row`);
    assert.ok(alpha.subarray(-width).some(Boolean), `${glyph} reaches the bottom of the row`);
  }

  const before = decode(footerIcon(colors, "success", "✔"), 3);
  rgb.splice(0, 3, 210, 120, 30);
  const after = decode(footerIcon(colors, "success", "✔"), 3);
  assert.deepEqual(after.alpha, before.alpha);
  const visible = before.alpha.findIndex(Boolean) * 4;
  assert.deepEqual([...before.rgba.subarray(visible, visible + 3)], [12, 34, 56]);
  assert.deepEqual([...after.rgba.subarray(visible, visible + 3)], rgb);
});

test("status icons fall back to styled text outside Kitty or with Kitty graphics disabled", t => {
  kitty(t);
  const colors = theme();
  const render = () => footerIcon(colors, "accent", "∴");
  const fallback = "accent(bold(∴))";
  decode(render(), 2); // Prime the image cache before changing terminal support.

  delete process.env.KITTY_WINDOW_ID;
  assert.equal(render(), fallback, "outside Kitty");
  process.env.KITTY_WINDOW_ID = "1";
  for (const mux of ["TMUX", "STY"]) {
    process.env[mux] = "1";
    assert.equal(render(), fallback, mux);
    delete process.env[mux];
  }
  for (const images of [null, "iterm2"] as const) {
    graphics(images);
    assert.equal(render(), fallback, `Pi image capability: ${images}`);
  }
});
