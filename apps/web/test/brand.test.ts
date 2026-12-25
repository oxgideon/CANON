import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const text = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const shapeOf = (svg: string) => / d="(M[^"]+)"/.exec(svg)?.[1];

it("has one symbol: the white and the lime one differ in nothing but the colour, and every icon has the same shape", () => {
  const [white, lime] = [text("../public/brand/kyro-symbol-white.svg"), text("../public/brand/kyro-symbol-lime.svg")];
  expect(white).toContain('fill="#FFFFFF"');
  expect(lime).toBe(white.replace("#FFFFFF", "#B7F51A"));
  const shape = shapeOf(white) as string;
  expect(shape.length).toBeGreaterThan(500);
  expect(text("../components/logo.tsx")).toContain(`"${shape}"`);
  expect(text("../components/logo.tsx")).toContain(/viewBox="[^"]+"/.exec(white)?.[0]);
  for (const icon of ["../app/icon.svg", "../public/brand/kyro-app-icon.svg"]) expect(shapeOf(text(icon))).toBe(shape);
});
