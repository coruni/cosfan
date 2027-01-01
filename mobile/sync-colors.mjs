import { readFileSync, writeFileSync } from "node:fs";
import { transformSync } from "esbuild";

const css = readFileSync(
  new URL("../src/styles/globals.css", import.meta.url),
  "utf8",
);

function tokens(selector) {
  const block = css.split(selector + " {")[1].split("}")[0];
  const palette = {};
  for (const name of [
    "background",
    "foreground",
    "card",
    "card-foreground",
    "popover",
    "popover-foreground",
    "primary",
    "primary-foreground",
    "secondary",
    "secondary-foreground",
    "muted",
    "muted-foreground",
    "accent",
    "accent-foreground",
    "destructive",
    "border",
    "input",
    "hairline",
    "ring",
  ]) {
    const value = block.split("--" + name + ": ")[1]?.split(";")[0];
    // Ask the existing web compiler for the sRGB fallback before OKLCH.
    const { code } = transformSync("a { color: " + value + " }", {
      loader: "css",
      target: "chrome80",
    });
    const color = code.match(
      /color: (#[0-9a-f]{6}(?:[0-9a-f]{2})?|transparent);/i,
    )?.[1];
    if (!color) throw Error("Cannot convert " + name);
    palette[name.replace(/-(.)/g, (_, letter) => letter.toUpperCase())] = color;
  }
  return palette;
}
const palettes = { light: tokens(":root"), dark: tokens(".dark") };
writeFileSync(
  new URL("./src/colors.json", import.meta.url),
  JSON.stringify(palettes, null, 2) + "\n",
);
