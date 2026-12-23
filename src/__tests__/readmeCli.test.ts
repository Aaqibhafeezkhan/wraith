import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * The CLI is not published to npm, so an instruction that names the package
 * cannot work. Our pages describe running it from this repository.
 */
const ROOT = path.resolve(__dirname, "../..");
const { name } = JSON.parse(readFileSync(path.join(ROOT, "cli/package.json"), "utf8")) as {
  name: string;
};

describe("the CLI instructions", () => {
  it.each(["README.md", "cli/README.md"])("%s runs it from the repository", (file) => {
    const page = readFileSync(path.join(ROOT, file), "utf8");

    expect(page).not.toContain(name);
    expect(page).toContain("cd cli\nnpm ci\nnpm link\nwraith --help\n");
  });
});
