import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { inflateSync } from "node:zlib";
import type { ExtensionUIContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import { resetCapabilitiesCache, setCapabilities, visibleWidth, type ImageProtocol } from "@earendil-works/pi-tui";
import { footerIcons } from "../src/footer-icon.ts";

function graphics(images: ImageProtocol) {
  setCapabilities({ images, trueColor: true, hyperlinks: false });
}

function kitty(t: TestContext) {
  const env = { KITTY_WINDOW_ID: "1", TERM: "xterm-kitty", TERM_PROGRAM: undefined,
    TMUX: undefined, STY: undefined, ZELLIJ: undefined };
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
  const writes: string[] = [];
  const terminal = { isTTY: true, write: (s: string) => writes.push(s) };
  const tui = { mode: "fullscreen" };
  let widget: { render(): string[] } | undefined;
  const ui = {
    setWidget(_key: string, factory?: (tui: unknown) => typeof widget) { widget = factory?.(tui); },
  } as Pick<ExtensionUIContext, "setWidget">;
  return { ...footerIcons(ui, terminal), writes, terminal, tui, widget: () => widget };
}

function theme(rgb = [12, 34, 56]) {
  return {
    bold: (text: string) => `bold(${text})`,
    fg: (color: ThemeColor, text: string) => `${color}(${text})`,
    getFgAnsi: (_color: ThemeColor) => `\x1b[38;2;${rgb.join(";")}m`,
  } as ExtensionUIContext["theme"];
}

function decode(upload: string, text: string, columns: number) {
  const match = /^\x1b_G([^;]+);([^\x1b]+)\x1b\\$/.exec(upload);
  assert.ok(match, "expected a separate Kitty upload");
  const header = new URLSearchParams(match[1].replaceAll(",", "&"));
  for (const [key, value] of Object.entries({ U: 1, f: 32, c: columns, r: 1, s: columns * 18, v: 36 })) {
    assert.equal(header.get(key), String(value), `Kitty placement field ${key}`);
  }
  const id = Number(header.get("i"));
  assert.equal(text, `\x1b[38;2;${id >> 16};${(id >> 8) & 255};${id & 255}m` + "\u{10eeee}".repeat(columns) + "\x1b[39m");
  assert.equal(visibleWidth(text), columns);
  const rgba = inflateSync(Buffer.from(match[2], "base64"));
  assert.equal(rgba.length, columns * 18 * 36 * 4);
  const alpha = Buffer.from(rgba.filter((_, i) => i % 4 === 3));
  return { rgba, alpha };
}

// At twice display resolution the 6×6 dots travel 12 px across and 24 px down.
function cometMask(frame: number) {
  const path = [[13, 3], [17, 3], [21, 3], [21, 11], [21, 19], [21, 27],
    [17, 27], [13, 27], [9, 27], [9, 19], [9, 11], [9, 3]];
  const mask = Buffer.alloc(36 * 36);
  for (let i = 0; i < 3; i++) {
    const [x, y] = path[(frame + i) % path.length];
    for (let row = y; row < y + 6; row++) {
      const start = row * 36 + x;
      mask.fill(255, start, start + 6);
    }
  }
  return mask;
}

test("all twelve Kitty Comet frames halve horizontal travel without shrinking the dots", t => {
  const { render, writes, clear } = kitty(t);
  const colors = theme();
  const frames = ["⠈⠉", "⠀⠙", "⠀⠸", "⠀⢰", "⠀⣠", "⢀⣀", "⣀⡀", "⣄⠀", "⡆⠀", "⠇⠀", "⠋⠀", "⠉⠁"];
  const rendered = new Set<string>();
  for (const [index, frame] of frames.entries()) {
    const text = render(colors, "accent", frame, " ");
    const { alpha } = decode(writes.at(-1)!, text, 2);
    assert.deepEqual(alpha, cometMask(index), frame);
    rendered.add(alpha.toString("base64"));
  }
  assert.equal(rendered.size, 12, "every frame has a distinct dot layout");
  for (const frame of frames) render(colors, "accent", frame);
  assert.equal(writes.length, 12, "no reuploads on subsequent rotations");
  clear();
  assert.equal(writes.filter(s => s.startsWith("\x1b_Ga=d,d=I,")).length, 12);
});

test("status glyphs fill one row and use the current theme colour", t => {
  const { render, writes } = kitty(t);
  const rgb = [12, 34, 56];
  const colors = theme(rgb);
  const statuses = [["∴", "accent", 2], ["◕", "warning", 2], ["✔", "success", 3], ["✘", "error", 2]] as const;
  for (const [glyph, color, columns] of statuses) {
    const text = render(colors, color, glyph);
    const { alpha } = decode(writes.at(-1)!, text, columns);
    const width = columns * 18;
    const edge = glyph === "✘" ? 2 * width : width;
    assert.ok(alpha.subarray(0, edge).some(Boolean), `${glyph} reaches the top of the row`);
    assert.ok(alpha.subarray(-edge).some(Boolean), `${glyph} reaches the bottom of the row`);
  }

  const check = render(colors, "success", "✔");
  const before = decode(writes[2], check, 3);
  rgb.splice(0, 3, 210, 120, 30);
  assert.equal(render(colors, "success", "✔"), check);
  const after = decode(writes.at(-1)!, check, 3);
  assert.deepEqual(after.alpha, before.alpha);
  const visible = before.alpha.findIndex(Boolean) * 4;
  assert.deepEqual([...before.rgba.subarray(visible, visible + 3)], [12, 34, 56]);
  assert.deepEqual([...after.rgba.subarray(visible, visible + 3)], rgb);
});

test("switching between regular and fullscreen restores cached uploads even while idle", t => {
  const icons = kitty(t);
  icons.render(theme(), "accent", "∴");
  const widget = icons.widget()!;
  assert.deepEqual(widget.render(), []);
  assert.equal(icons.writes.length, 1);
  for (const mode of ["regular", "fullscreen"]) {
    icons.tui.mode = mode;
    widget.render();
    widget.render();
  }
  assert.deepEqual(icons.writes, Array(3).fill(icons.writes[0]));
  icons.clear();
  assert.equal(icons.widget(), undefined);
});

test("status icons fall back to styled text outside Kitty or with Kitty graphics disabled", t => {
  const icons = kitty(t);
  const colors = theme();
  const render = () => icons.render(colors, "accent", "∴");
  const fallback = "accent(bold(∴))";
  const text = render();
  decode(icons.writes[0], text, 2);
  icons.terminal.isTTY = false;
  assert.equal(render(), fallback, "redirected stdout");
  icons.terminal.isTTY = true;

  delete process.env.KITTY_WINDOW_ID;
  assert.equal(render(), fallback, "outside Kitty");
  process.env.KITTY_WINDOW_ID = "1";
  process.env.TERM = "xterm-256color";
  assert.equal(render(), fallback, "inherited Kitty ID");
  process.env.TERM = "xterm-kitty";
  process.env.TERM_PROGRAM = "herdr";
  assert.equal(render(), fallback, "nested terminal");
  delete process.env.TERM_PROGRAM;
  for (const mux of ["TMUX", "STY", "ZELLIJ"]) {
    process.env[mux] = "1";
    assert.equal(render(), fallback, mux);
    delete process.env[mux];
  }
  for (const images of [null, "iterm2"] as const) {
    graphics(images);
    assert.equal(render(), fallback, `Pi image capability: ${images}`);
  }
});
