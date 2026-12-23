import { readFileSync } from "fs";
import path from "path";

/**
 * #648: a second closing fence after a JavaScript example opened a new code
 * block in README.md. The block ended only some sixty lines later, so GitHub
 * showed the title "API Reference", the whole "CORS" section with its table
 * and the start of "Selecting a network" as raw text. The headings inside did
 * not exist on the page, so the link `[CORS](#cors)` led nowhere.
 *
 * The rule used here: a line that starts with three backticks opens a block.
 * Inside a block, only a line with three backticks and nothing after them
 * closes it. So a line such as "```bash" inside an open block does not close
 * it, which is how the broken block ran on past the next example.
 */

/** Headings that must be real headings, not text inside a code block. */
const REQUIRED_HEADINGS = ["## API Reference", "### CORS", "### Selecting a network"];

interface FenceScan {
  /** Lines that are inside a code block, without the fence lines themselves. */
  insideBlock: string[];
  /** Lines that are outside every code block. */
  outsideBlock: string[];
  /** 1-based line where a block that never closes was opened, or null. */
  openAtEnd: number | null;
}

export function scanFences(markdown: string): FenceScan {
  const insideBlock: string[] = [];
  const outsideBlock: string[] = [];
  let openedAt: number | null = null;

  markdown.split(/\r?\n/).forEach((line, index) => {
    if (openedAt === null) {
      if (line.startsWith("```")) openedAt = index + 1;
      else outsideBlock.push(line);
      return;
    }
    if (line.trimEnd() === "```") {
      openedAt = null;
      return;
    }
    insideBlock.push(line);
  });

  return { insideBlock, outsideBlock, openAtEnd: openedAt };
}

/** The required headings that are inside a code block or not on the page at all. */
export function headingsNotShown(markdown: string, headings: readonly string[]): string[] {
  const { outsideBlock } = scanFences(markdown);
  return headings.filter((heading) => !outsideBlock.some((line) => line.trimEnd() === heading));
}

describe("scanFences", () => {
  it("separates the lines inside a block from the lines outside", () => {
    const scan = scanFences(["# Title", "```js", "const a = 1;", "```", "text"].join("\n"));
    expect(scan.insideBlock).toEqual(["const a = 1;"]);
    expect(scan.outsideBlock).toEqual(["# Title", "text"]);
    expect(scan.openAtEnd).toBeNull();
  });

  it("reads the Windows line ending too", () => {
    const scan = scanFences("```js\r\nconst a = 1;\r\n```\r\n## Heading\r\n");
    expect(scan.outsideBlock).toContain("## Heading");
    expect(scan.openAtEnd).toBeNull();
  });

  it("does not close a block on a fence that has a language after it", () => {
    const scan = scanFences(["```", "## Hidden", "```bash", "curl x", "```", "## Shown"].join("\n"));
    expect(scan.insideBlock).toEqual(["## Hidden", "```bash", "curl x"]);
    expect(scan.outsideBlock).toEqual(["## Shown"]);
  });

  it("reports a block that is still open at the end of the file", () => {
    expect(scanFences(["text", "```js", "const a = 1;"].join("\n")).openAtEnd).toBe(2);
  });
});

describe("the defect of #648, on a small text", () => {
  const good = ["```javascript", "// }", "```", "", "## API Reference", "", "### CORS", "", "| a | b |", "", "### Selecting a network", "", "```bash", "curl x", "```", ""];
  const broken = [...good.slice(0, 3), "```", ...good.slice(3)];

  it("is accepted without the extra fence", () => {
    expect(headingsNotShown(good.join("\n"), REQUIRED_HEADINGS)).toEqual([]);
    expect(scanFences(good.join("\n")).openAtEnd).toBeNull();
  });

  it("is refused with the extra fence: all three headings are inside a block", () => {
    expect(headingsNotShown(broken.join("\n"), REQUIRED_HEADINGS)).toEqual(REQUIRED_HEADINGS);
  });
});

describe("README.md", () => {
  const readme = readFileSync(path.resolve(__dirname, "../../README.md"), "utf8");

  it.each(REQUIRED_HEADINGS)("shows %s as a heading, not as text in a code block", (heading) => {
    expect(headingsNotShown(readme, [heading])).toEqual([]);
  });

  it("has each of these headings exactly once", () => {
    const lines = readme.split(/\r?\n/).map((line) => line.trimEnd());
    for (const heading of REQUIRED_HEADINGS) {
      expect(lines.filter((line) => line === heading)).toHaveLength(1);
    }
  });

  it("has no code block that is still open at the end of the file", () => {
    expect(scanFences(readme).openAtEnd).toBeNull();
  });

  it("still links to the CORS section", () => {
    expect(readme).toContain("(#cors)");
  });
});
