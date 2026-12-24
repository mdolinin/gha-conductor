import {describe, expect, it} from "vitest";
import {githubId} from "../src/github_ids.js";

describe("githubId", () => {
    it("returns a number id unchanged", () => {
        expect(githubId(162_345_678_901)).toBe(162_345_678_901);
    });

    it("rejects a bigint id instead of losing precision", () => {
        expect(() => githubId(9_007_199_254_740_993n)).toThrow(RangeError);
    });
});
