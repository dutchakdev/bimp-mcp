import { describe, it, expect } from "vitest";
import { project } from "../../src/utilities.js";

describe("project", () => {
  it("returns items unchanged when neither fields nor light given", () => {
    const items = [{ a: 1, b: { uuid: "u", name: "n", x: 2 } }];
    expect(project(items)).toEqual(items);
  });

  it("keeps only the requested top-level fields", () => {
    const items = [{ a: 1, b: 2, c: 3 }];
    expect(project(items, ["a", "c"])).toEqual([{ a: 1, c: 3 }]);
  });

  it("in light mode collapses nested objects to {uuid,name} and drops nested objects without them", () => {
    const items = [
      {
        name: "Inv",
        counterparty: { uuid: "u1", name: "Acme", extra: "x" },
        measurements: { height: 0, width: 0 },
        sum: 100,
      },
    ];
    expect(project(items, undefined, true)).toEqual([
      { name: "Inv", counterparty: { uuid: "u1", name: "Acme" }, sum: 100 },
    ]);
  });

  it("applies fields then light together", () => {
    const items = [
      { name: "Inv", counterparty: { uuid: "u1", name: "Acme" }, junk: { foo: 1 }, sum: 5 },
    ];
    expect(project(items, ["name", "counterparty", "junk"], true)).toEqual([
      { name: "Inv", counterparty: { uuid: "u1", name: "Acme" } },
    ]);
  });
});
