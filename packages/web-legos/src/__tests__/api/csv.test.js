import { describe, expect, it } from "vitest";
import { toCsv } from "../../../api/csv.js";

describe("toCsv", () => {
  it("quotes every value and doubles quotes inside", () => {
    expect(toCsv([["Name", "Spots"], ['Ann "Annie" Lee, Jr.', 2], [null, undefined]])).toBe(
      '\uFEFF"Name","Spots"\r\n"Ann ""Annie"" Lee, Jr.","2"\r\n"",""',
    );
  });

  it("keeps text from running as a spreadsheet formula, and leaves numbers alone", () => {
    for (const text of ["=HYPERLINK(1)", "+1", "-1", "@SUM(A1)"]) expect(toCsv([[text]])).toBe(`\uFEFF"'${text}"`);
    expect(toCsv([[-5]])).toBe('\uFEFF"-5"');
  });
});
