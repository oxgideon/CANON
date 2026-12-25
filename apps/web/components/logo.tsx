import localFont from "next/font/local";

const jakarta = localFont({ src: "../app/fonts/plus-jakarta-sans-latin-wght-normal.woff2", weight: "200 800", fallback: ["DM Sans", "system-ui", "sans-serif"] });

/** The official symbol, from the supplied white artwork. Its shape and proportions must not change, and only the colour differs. */
const SHAPE = "M723.3 738.7C628.5 757.2 531.3 701.4 486.3 619.6C441.4 538.3 448.2 431.3 452.4 330.4C454.4 279.7 455.9 230.5 471.4 186.8C486.6 143.7 515.5 105.9 552.7 78.8C590.4 51.3 636.7 34.9 685.4 35.2C733.4 35.4 783.9 51.8 815.5 86.6C847.6 121.9 860.4 176.1 844.8 217.4C829.3 258.7 785.3 287.2 741.9 305.4C698.3 323.6 655.2 331.3 606.6 343.8C582.7 350 557.4 357.2 544.2 373.8C537.6 382.1 534.1 392.7 538.6 400.6C543.2 408.5 555.8 413.6 567.9 418.2C617 436.9 656.7 445.9 702.4 459.3C747.5 472.4 798.4 489.8 826.3 526.1C854.5 562.9 858.9 619.3 837.4 661.2C816.3 702.5 770.1 729.6 723.3 738.7ZM191.7 777C145.6 778.1 98.8 768.9 63.5 742.7C28.1 716.5 4.2 673.4 1.3 628.5C-1.7 583.7 16.2 537.1 42.4 501.6C55.7 483.6 71.2 468.5 84.6 450.7C97.7 433.4 109 413.7 110.4 394.3C113.5 355 76.3 317.4 47.2 281.7C32.5 263.7 19.8 246.2 11.5 225.1C3.3 204.5 -0.7 180.5 0.1 157.6C1.8 111.2 23.7 69.1 57.7 41.4C91.2 14.1 136.6 0.9 181.9 0C227.9 -0.8 273.8 11 308.5 38.5C343.1 66 366.5 109.3 368.9 153C371.3 196.7 352.8 240.9 325.7 276.3C312 294.2 296 309.8 282.5 327.4C269.3 344.5 258.4 363.5 257.3 382.8C256.3 402.6 265.7 422.8 278.9 441.6C291.6 460 307.9 477.2 321.2 495.2C334.9 513.7 345.6 533.1 353.6 553.3C361.4 573.1 366.6 593.7 366.9 615.1C367.6 658.6 348.2 705.6 315.8 735C283.3 764.3 237.9 775.8 191.7 777ZM821 388.5a52.7 52.7 0 1 0 105.4 0a52.7 52.7 0 1 0 -105.4 0Z";

/** White on dark, and lime on light. */
export function Symbol({ height = 28, on }: { height?: number; on: "dark" | "light" }) {
  return (
    <svg height={height} viewBox="0 0 926.4 777.1" aria-hidden="true">
      <path fill={on === "dark" ? "var(--white)" : "var(--lime)"} d={SHAPE} />
    </svg>
  );
}

/** For dark backgrounds. */
export function Logo() {
  return <><Symbol height={26} on="dark" /><span className={`wordmark ${jakarta.className}`}>kyro</span></>;
}
