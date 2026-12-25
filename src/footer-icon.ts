import type { ExtensionUIContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import { deleteKittyImage, getCapabilities } from "@earendil-works/pi-tui";
import { randomInt } from "node:crypto";
import { deflateSync, gunzipSync } from "node:zlib";

// One-row alpha masks sampled at 36 px. At 18 px, the clock, check and X
// use 3 px strokes.
const masks: Record<string, string> = {
  // pi-review/fonts/warning.svg (MIT, © 2026 Tomas Rackauskas).
  "⚠": "H4sIAAAAAAAAA7XSPSxDURQH8KOIFgkibSK+2wFpEMEmTIgYSISBRSKWGtTAYJKIRYh0sFhq0EmCxYCoj8F3wkYsYhBBkFY0Qdu/856+19e+vmcQZ3nn5PzuvefePKL/iaTfQJHH/3nWpUtKnyDEiJ7xigRfFdqkjfsz7a/AqiYxnANXKTTGskHL9HOzk8h4Cxxp3E7uCbYjsRmVzoicmSCyn4E1osoWE7WzHkxkpoGgnRzASTJtA3cZapL/DiwQ7fEWZVQfBsbVxg0ECokO2VQRLQN+SzypDAJTJBvrBzAXb9aBl5yooXngwxZLGrnlJIWx+IGlGJJ0ANykKQ1NAOFapenmTh/FmMx7wKsgKZfAhUFMN9gUi9kQZ81R44iWTY9frp8s9VpeGNl2Rx7NKGU9vLJXKlTjxV+EyOwDPFLDfno3rHyQSBHzXFtAyCoV/LBPWUJi+wRc8gHHvLZaKqpCwKSQ8D/hM8um9Q3u6EiLwIPws20Cs4pJM/IURTnvWsLfFWCv3Jo4nGxy2QxANw7F99zXI4E68dD0OZ+WCO3WSKMZCjTmMalf/0/xDSUNUlAQBQAA",
  "🪶": "H4sIAAAAAAACA2NgoCHg8mqaPCFHG48Kkc4v/8HgmBEuJRZP/8PAryTsSvx+/EeA3+7YlHgiK/n//zEXFlN+gmQeVv+FKcrDYcpDZYZEmKJD2E25J8/AoPoK5iImVCUuYCV35BgYtJ7BXSSKosTkE0jslgyKkv8CyEpUX4KEbkozMJi8RSj5yoikhOMiSOiGFAODKZKS/zuQjZkCErkqwcDg8Bk5gDKQlOj/+f///xVxBga3r8hK3iCH4er///9fk2Bg8Pr+H5cxon/+/78gwsAQ8gtFyQ7k0In+//+cMAND9G8UJZf4kV3cCVYS8wdFyXVJlPBbdEqQgSHrH0Tux4nVfflBphJoMZUpwMBQ9A9mwBYDHOmvHMmWf5v1sClpRnHK/4scGCoYe/7jcy5YyRRUJZfEMJQwzUFVspEfQwnzYhQVVyMZMZSwrgLrrZ+0dPupA9sb7ZkwPcS2HqRkJQu+zA22aCkzPiUC/wgqYWC5R1AJA4Pa/AJmBroAABuKG40QBQAA",
  "🤖": "H4sIAAAAAAACA2NgoA1wCQ11IaTmzP//Z4aRGvOVT379RwG/Hq8wQ1ES/fs/FvA7EkmJ0Of/WMEnQYSaxP84QBxCTRcuNZ0INTNwqZmBUDMTl5qZEHnNM9UQNdeMjY2ND4FYh0CsaxA11Wc0GRiM/8+EqAEH3SYQaxM0MP+DpYwHsZon5eXl5WDfXAOxnmBTgz18iFbDZSzPMAWXmikM8sZckLCuw6WmBhFfTrjUOCDUMJ7CruQ4I1JClDmJVYk0SoJmdKydMhMFTKlxYGQYugAAWlWkbxAFAAA=",
  "∴": "H4sIAAAAAAAAA2NgQADVWWuhYGUmMwNWwNLy4y8U/DvBjl0N64Tf/2HgPMeoGnLUsLT9gqs5hSOcGS1beqCgOwlHfI0CmgJuh6BAMAjyU4eJMZsHQkGAOYjvfv0pFDyZzQhVo3oULnYaxM//A4/tAzA1Lm/hYj9B/CKEmv0wNW4INT9GupoCLGpcEWq+g/ger3/DwEqYGpXrMKFf9xkYAPGinjIQBQAA",
  "◕": "H4sIAAAAAAAAA3WTO08CQRDHh7sTYwIKYqNi4qewELXUYIOPUqMJPj4OhygkUvqg9VUYgaCJz0Kl8VGraKLhLE04TNbc7OxxHOs0M//d3+3MztwCNCy0kLuvmqZRzi2GQGaemVKd2fZ7OutpQUaumMuuR5sJbc1NWJbSHEjwRIYwVgjaSOBRjjD23C0S2ae8rk/0t7X1jade7JMoXZJ0ZUkVJ6vxN1ET6gipfZ/zFr49WsbbXdAHiiW8ie/vhNeKFJ2vX3kAYjw8QARwQ8dQoZNmAIoYvPt5CsMSBqXjNZ1CwMRgmcrgn5KI87H0zPEraTJGfUW1uI0uDTIGUqhyt+iicmYCVfkLXbiZyQ5y1YvK+EHX0cwwM4k90lDUXYwhBqU7mE90A4LRBYM96uMhr3lSMN6k6WCo5i10mcYwB7OmnWsdN3ddPURqk+ZKPVzoqqFfBYkt81mEoIDBR2cr4q/gVsn+N45VN6Ls851pADjn4YbiQugXvrTe4jB15Kgpnf+AliMoE6Q+Vu3baSvvtJjkC+qxaG4lEx1o94ajafEqWF58Fnhg/9hT46H6D+VIPuioUE3IEN3ZfQAYOnMTN2OtbY0VzQZQL07JpgMQnNu+q9Zq1budeWch8AfzQ9ZMEAUAAA==",
  "✔": "H4sIAAAAAAAAA5XTO0gDQRAG4D93mMTOBwkWIYigghZiJRgbG+EKOxs7BRubw85KCAaxEIIEbMROsBCxEKwkTQQDUdOZQu1MoYURDsWoya1kZ9dgc5nd6gbmY29mZwDmmb9plFLcZHWGz4UQwkuYmK5MXcjjGqDBohDGauFNI/4fWjvaiHt2NyJH2nyko1zUV9DojN+/gYoydTfERvE7XdEk26D3VqFijI96rhU67eaj6KVCuxYfhQ414htgS6F9fvOAZYUOTND0N6HjwJpSpX87F68SugrsXsJrTXRSh/YFocfgd3JlUk6HGUKvo8FlkHrvp8hpyrDpBCMkf2Tehgxiz3TVZgcE0Ba9yOJPCOXtjmrCl5mrAFYIPXEmlrr2YGPIk1+NGQbCHN2wZKuZ3eYggHapuk6oHOapRUqn+j7HeQhWWbTPGhMBThsVDPYwr9HXGB9hylcqbYD+hqISMVIjchX9WSME5FpqzxAhnK3Vspz3/QVY25dZmAcAAA==",
  "✘": "H4sIAAAAAAAAA2NgIAqw9b1718eGX7z//////1cyoithXAkS74dw3oLY/1vR1bSChd8iq/mfiKok8T+ymn4I75cTshKnXxBRqF0cRyHcjzoIJRrvIGKnuKACIrchAvfEGXCKYOjCZjKD3Q+I4ComsK+XQF3oguKLBIgoJATaoJx0tNBAEkdRjxKqcPNR7UUBHMcgUu+g7j/GgaEE4V8MXyMDWAhg+BoZwFyC4WtkkAhTk4hTCdzXGCFDkl1EuJkIvxMRhsTEBRFxSkTaICKNEZFWiUjzxOQdYvIgMXmZmDKBmLKFmDKKIAAAeMydAxAFAAA=",
};

function upload(id: number, glyph: string, cols: number, rgb: number[]) {
  const alpha = gunzipSync(Buffer.from(masks[glyph], "base64"));
  const rgba = Buffer.alloc(4 * alpha.length);
  alpha.forEach((a, i) => {
    rgba.set(rgb, i * 4);
    rgba[i * 4 + 3] = a;
  });
  const header = `\x1b_Ga=T,U=1,q=2,i=${id},f=32,s=${cols * 18},v=36,o=z,c=${cols},r=1;`;
  return header + deflateSync(rgba).toString("base64") + "\x1b\\";
}

// KITTY_WINDOW_ID alone can leak into other terminals or multiplexer panes.
function directKitty() {
  const { TERM, TERM_PROGRAM, KITTY_WINDOW_ID, TMUX, STY, ZELLIJ } = process.env;
  return KITTY_WINDOW_ID && TERM === "xterm-kitty" && (!TERM_PROGRAM || TERM_PROGRAM.toLowerCase() === "kitty") &&
    !TMUX && !STY && !ZELLIJ && getCapabilities().images === "kitty";
}

// Upload each virtual placement separately, without moving the cursor. Only
// text belongs in setStatus: Pi treats image lines as opaque to overlays and
// redraws the entire alternate screen whenever an image line changes.
export function footerIcons(ui: Pick<ExtensionUIContext, "setWidget">,
                            terminal: { isTTY?: boolean; write(text: string): void } = process.stdout) {
  // Reserve room for both placements of each glyph in the five status colours.
  const firstId = randomInt(65536, 0x1000000 - Object.keys(masks).length * 2 * 5);
  const cache = new Map<string, { id: number; tint: string; text: string; data: string }>();
  const widget = "pi-child-icon-screen";

  // Kitty stores graphics separately on the normal and alternate screens.
  // Pi's widget TUI reference follows renderer changes even while we're idle.
  function watchScreen() {
    ui.setWidget(widget, tui => {
      let mode = tui.mode;
      return {
        invalidate() {},
        render() {
          if (mode !== tui.mode) {
            mode = tui.mode;
            for (const { data } of cache.values()) terminal.write(data);
          }
          return [];
        },
      };
    }, { placement: "belowEditor" });
  }

  function render(theme: ExtensionUIContext["theme"], color: ThemeColor, glyph: string, alternate = false) {
    const fallback = () => theme.fg(color, theme.bold(glyph));
    if (!terminal.isTTY || !directKitty() || !Object.hasOwn(masks, glyph)) return fallback();

    const tint = theme.getFgAnsi?.(color);
    const match = tint?.match(/38;2;(\d+);(\d+);(\d+)m/);
    if (!match) return fallback();
    // Adjacent placeholders with the same ID continue one image in Kitty.
    // Alternate IDs across slots, and keep queued and running tints independent.
    const key = `${glyph}:${color}:${alternate}`;
    const cached = cache.get(key);
    if (cached?.tint === tint) return cached.text;

    const id = cached?.id ?? firstId + cache.size;
    const cols = glyph === "✔" ? 3 : 2;
    const data = upload(id, glyph, cols, match.slice(1).map(Number));
    if (!cache.size) watchScreen();
    terminal.write(data);
    // Kitty reads the 24-bit image ID from the placeholder's foreground color.
    const idColor = `\x1b[38;2;${id >> 16};${(id >> 8) & 255};${id & 255}m`;
    const text = idColor + "\u{10eeee}".repeat(cols) + "\x1b[39m";
    cache.set(key, { id, tint, text, data });
    return text;
  }

  function clear() {
    if (cache.size) ui.setWidget(widget, undefined);
    for (const { id } of cache.values()) terminal.write(deleteKittyImage(id));
    cache.clear();
  }
  return { render, clear };
}
