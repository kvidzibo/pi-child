import type { ExtensionUIContext, ThemeColor } from "@earendil-works/pi-coding-agent";
import { deleteKittyImage, getCapabilities } from "@earendil-works/pi-tui";
import { randomInt } from "node:crypto";
import { deflateSync, gunzipSync } from "node:zlib";

// Alpha masks from the existing bold glyphs in Kitty (Hack Nerd Font Mono,
// DejaVu Sans Mono fallback). Each mask fits one row, sampled at 36 px.
// Keep the Comet's 4×4 orbit, enlarging its three dots with one pixel between them at 18 px.
const masks: Record<string, string> = {
  "∴": "H4sIAAAAAAAAA2NgQADVWWuhYGUmMwNWwNLy4y8U/DvBjl0N64Tf/2HgPMeoGnLUsLT9gqs5hSOcGS1beqCgOwlHfI0CmgJuh6BAMAjyU4eJMZsHQkGAOYjvfv0pFDyZzQhVo3oULnYaxM//A4/tAzA1Lm/hYj9B/CKEmv0wNW4INT9GupoCLGpcEWq+g/ger3/DwEqYGpXrMKFf9xkYAPGinjIQBQAA",
  "◕": "H4sIAAAAAAAAA2NggAEmOfva3bdfvn9172CrkyITAxagmLPz+Z//EPD31b4CFQwVQrknvv1HBj9Ol4iiqGA2WwlW8ffN9T1XYaq+b3JkRShh8j/3Dyj47XStn4lgLcKs6zEscFOC7wAFfh5LlQEJ1SBZ+DQFZpLLFSD3VZ80hIes5v+jKGawoPguIOdBCh8DFjX/L+qDbWr69f///RBmBqxq/i3gAYqZ3Pz//0M2wgeoav6/DgQa0/L3/79Fggy41PxfIsygffr//ydmDLjVPLBi8P7w//9SPjxqfuUz9Pz7/z2OAY+a/1sZDgJDygmvmusMN4BhoIdXzSuGx///75PCq+Yzw8v//y9kxCFA1Bp0NT8YnqELYYCvDPcIqnnHcJagmocMywmqOc6Q8pOAkn+TGSwJOei9F4MIIcuOqTMwRLzDq+RnETBcRTbjVXNSGRT4To/xKPmQDI4g9trPOJX8mMgDiUXhKb9wKPmzSAIW1SLTv2JV8n2RDCI9CDZii9oXncLIiYbXdd93dKcc8uVnQAXS2Qc//kOo+Hw0X5YBE0hFTzzz4vu///9+vro4I16eEYsSIODStvdKbM70cdTjRVEAANNfSy0QBQAA",
  "✔": "H4sIAAAAAAAAA2NgIAgYOUUcp23du2fHhmlahFVDAZNizvEPv/+AwLcWYjWx22z99h8K7roSp4dRPPXWP5iml/lcxOlS6n4L0/P/Yy0vcZq0532Ba/reIUScJr1V3+Gafi+QIU6TwVqEpn+b9Yh0HpJN/484MBGlSXXRN4SmK4EsRGmSnowIiP8PkojTxFf5HqHpZTFxmhhDnyM0fWpnJkoTk8s1hKbvi6WIs8loP0LT7526+NRyqxvJQJwitfAvXNPfUw64tbAoe1buvjhXBcTmKkEE37/bAbgjSihpw0ugmj/FwFTN4v8Yoel5PO7g421/BVF1XIOByeAEPG/8/1TNgdt9trD88NGZgX3uT7imXzPF8QREzA+YuqliGW8Q4bdZixGPLmt4On3cgci7/09b402ycu/gAf0JEegPfPCnc8nb/zHB+zwCxYTooX8Ymn5OJZSQ+KZg6Pq3lWDmZfb8hq7rnCMhTQwM8tfQND1PIqyJQWg6qqavU0SI0MXk/gFZ099dxNUDigeRdd3xJ0oTA1vyL4Smz53sxOli0LuAcN8BWSI1MbDnwpL6v4fhxGpiYNDa9PXP379///w4n8lNvC4W0ej1p88fW5crz0lQEwBZQKGomAcAAA==",
  "✘": "H4sIAAAAAAAAA2NgwAWkp19IYEMR4eBhQlWiuPDH//PqyCK8vbudUJQYbv7z///XIm0OKF+4uLH8+f9tfEhKjPf//Q8Ev66GQgXc3/39/Of/12xGmApGmyP//kPABIgISy+Ee04XpsbmFFTF/yeBUDWdEP6/uTwQU+xOwpQ8ioP5zOszROR9NJhrAVdyPwruWYWjULFLZkCe6WGYkrshLAhfVP2B2rZakEFzD8y5jyIYEUoYLB5AhX80qq6BKXkai2QKAwPrApjxr079hLLeJqEFvOOb/2jgSw07qhIGgeVoSn5NFmJAB76vUJT8XSuLoYSBdRGKmkOamEqAwf8EScl9V2xKGDjaf8GVfM1nwqqGweM5XM23alasStS2/EHY9TwAmxKZ5X+R3XxcB1OJwIyfyEr+/9uE4XfWmq/oYdjPj6qELes9elT8/5iLEqMMIY8xlPz//wIlZZheRHjoO0LRbV9EKMmuhws/iF+PZNJ5ZbiauXAvvU5lsbqNUPMTkSs/w8Q+VbAxsOR9gat5qA1Xcx3m3R5Q1hGYAw3MP1uCESXCEkgC/rdWAsyVOwBRc08VyVvQ9H7SCMp3ugJM1vfetXMiqdn6G6TkvjOMz+hz8FC4vo8ocghqzzn3+v+XYkRgMCvIY6QfdrEpv+djJnE0oJaujE8JAKjwQs8QBQAA",
  "⠈⠉": "H4sIAAAAAAAAA2NggIKG/xDAwABlNCAJDXM1Dg0QwMAAZTggCY2CUTAKRgoAAK8nnoAQBQAA",
  "⠀⠙": "H4sIAAAAAAAAA2NgwAD/IaCBoQHKwlQybNU0QIADgwOUhUUNSYAYc/C4Z9irGQWjYDABAIGvP5gQBQAA",
  "⠀⠸": "H4sIAAAAAAAAA2NgwA0a/kMAHiXDVo1DAwTgU0MMIMacweZ3eqqhFhhs/hqKaXUUMDAAAEH1i0UQBQAA",
  "⠀⢰": "H4sIAAAAAAAAA2NgGAW0BA4NEIBPTcN/CBiJaqgFBpu/6KmGmDRGDBhNq///AwCGDxQpEAUAAA==",
  "⠀⣠": "H4sIAAAAAAAAA2NgGAWjYOiDhv8QMBLVODRAAD41+KyAAAd85kBd0YDPPcNCDQC/0VpBEAUAAA==",
  "⢀⣀": "H4sIAAAAAAAAA2NgGAWjYBSMOODQAAEMDFCGA5IQFDT8hwAGBiijAUloeKoBADNmT60QBQAA",
  "⣀⡀": "H4sIAAAAAAAAA2NgGAWjYBSMFNAAAQ4MDlAWkhAM/IeABoYGKAtJaLirAQCXKu+PEAUAAA==",
  "⣄⠀": "H4sIAAAAAAAAA2NgGAWjYGiA/xDQMBLVNECAAz41xAC4OQ5QFj73NEBZI0gNABCs53MQBQAA",
  "⡆⠀": "H4sIAAAAAAAAA2NgGAWUggYIcMCn5j8ENIxENdQCg81f9FRDTBojBoymVfxqAAcQ7+8QBQAA",
  "⠇⠀": "H4sIAAAAAAAAA/v/HwwaGPCA/8NUTQMEOOBTQwwgxpzB5nd6qqEWGGz+GoppdRTgBwCJDmFgEAUAAA==",
  "⠋⠀": "H4sIAAAAAAAAA/v/HwwaGBogjP8MmOD/MFXTAAEODA5QFhY1xAC4OXgA3D0jUM0oGAVDBQAAGd6G7BAFAAA=",
  "⠉⠁": "H4sIAAAAAAAAA/v/HwwaGBogjP8MDP9hQjDwf5iqaYAABwYHKAtJaBSMglEw8gAAQo8vQRAFAAA="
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
  const firstId = randomInt(65536, 0x1000000 - Object.keys(masks).length);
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

  function render(theme: ExtensionUIContext["theme"], color: ThemeColor, glyph: string) {
    const fallback = () => theme.fg(color, theme.bold(glyph));
    if (!terminal.isTTY || !directKitty() || !Object.hasOwn(masks, glyph)) return fallback();

    const tint = theme.getFgAnsi?.(color);
    const match = tint?.match(/38;2;(\d+);(\d+);(\d+)m/);
    if (!match) return fallback();
    const cached = cache.get(glyph);
    if (cached?.tint === tint) return cached.text;

    const id = cached?.id ?? firstId + cache.size;
    const cols = glyph === "✔" ? 3 : 2;
    const data = upload(id, glyph, cols, match.slice(1).map(Number));
    if (!cache.size) watchScreen();
    terminal.write(data);
    // Kitty reads the 24-bit image ID from the placeholder's foreground color.
    const idColor = `\x1b[38;2;${id >> 16};${(id >> 8) & 255};${id & 255}m`;
    const text = idColor + "\u{10eeee}".repeat(cols) + "\x1b[39m";
    cache.set(glyph, { id, tint, text, data });
    return text;
  }

  function clear() {
    if (cache.size) ui.setWidget(widget, undefined);
    for (const { id } of cache.values()) terminal.write(deleteKittyImage(id));
    cache.clear();
  }
  return { render, clear };
}
