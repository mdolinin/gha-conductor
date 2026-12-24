import {vi, describe, expect, it, beforeEach} from "vitest";
import {Logger} from "probot";
import {BaseBranchTrustChecker} from "../src/base_branch_trust.js";

const logMock = {info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn()} as unknown as Logger;

const getBranchRules = vi.fn();
const getBranchProtection = vi.fn();
const octokit = {
    rest: {repos: {getBranchRules, getBranchProtection}},
    paginate: vi.fn(async (fn: any, params: any) => (await fn(params)).data),
} as any;

const rules = (...items: any[]) => ({data: items});
const reviewRule = (count: number) => ({type: "pull_request", parameters: {required_approving_review_count: count}});
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), {status});

describe("BaseBranchTrustChecker", () => {
    let now = 0;
    let checker: BaseBranchTrustChecker;

    beforeEach(() => {
        vi.clearAllMocks();
        now = 1_000;
        checker = new BaseBranchTrustChecker(logMock, 60_000, () => now);
        getBranchRules.mockResolvedValue(rules());
        getBranchProtection.mockRejectedValue(httpError(404));
    });

    it("trusts the default branch without any API call", async () => {
        expect(await checker.check(octokit, "o", "r", "main", "main")).toEqual({trusted: true, reason: "default branch"});
        expect(getBranchRules).not.toHaveBeenCalled();
        expect(getBranchProtection).not.toHaveBeenCalled();
    });

    it("trusts a branch whose ruleset requires an approving review", async () => {
        getBranchRules.mockResolvedValue(rules({type: "deletion"}, reviewRule(1)));
        expect(await checker.check(octokit, "o", "r", "release-1", "main")).toMatchObject({trusted: true});
        expect(getBranchRules).toHaveBeenCalledWith(expect.objectContaining({owner: "o", repo: "r", branch: "release-1"}));
        expect(getBranchProtection).not.toHaveBeenCalled();
    });

    it("trusts a branch whose classic protection requires an approving review", async () => {
        getBranchProtection.mockResolvedValue({data: {required_pull_request_reviews: {required_approving_review_count: 2}}});
        expect(await checker.check(octokit, "o", "r", "release-1", "main")).toMatchObject({trusted: true});
    });

    it("does not trust an unprotected branch", async () => {
        expect(await checker.check(octokit, "o", "r", "feature", "main"))
            .toEqual({trusted: false, reason: "it does not require pull request review"});
    });

    it("does not trust a branch whose rules do not require an approving review", async () => {
        getBranchRules.mockResolvedValue(rules({type: "deletion"}, reviewRule(0)));
        getBranchProtection.mockResolvedValue({data: {required_status_checks: {contexts: ["ci"]}}});
        expect(await checker.check(octokit, "o", "r", "feature", "main")).toMatchObject({trusted: false});
    });

    it("fails closed when the rulesets cannot be read", async () => {
        getBranchRules.mockRejectedValue(httpError(500));
        getBranchProtection.mockResolvedValue({data: {required_pull_request_reviews: {required_approving_review_count: 1}}});
        expect(await checker.check(octokit, "o", "r", "release-1", "main"))
            .toEqual({trusted: false, reason: "its protection could not be read"});
        expect(logMock.error).toHaveBeenCalled();
    });

    it("fails closed when branch protection cannot be read", async () => {
        getBranchProtection.mockRejectedValue(httpError(403));
        expect(await checker.check(octokit, "o", "r", "release-1", "main"))
            .toEqual({trusted: false, reason: "its protection could not be read"});
        expect(logMock.error).toHaveBeenCalled();
    });

    it("treats a missing Administration permission as untrusted, caches it and logs a warning", async () => {
        getBranchProtection.mockRejectedValue(Object.assign(httpError(403),
            {message: "Resource not accessible by integration"}));
        const result = await checker.check(octokit, "o", "r", "release-1", "main");
        expect(result.trusted).toBe(false);
        expect(result.reason).toContain("Administration (read) permission");
        expect(logMock.warn).toHaveBeenCalledTimes(1);
        expect(logMock.error).not.toHaveBeenCalled();
        await checker.check(octokit, "o", "r", "release-1", "main");
        expect(getBranchProtection).toHaveBeenCalledTimes(1);
    });

    it("caches an answer until the TTL expires", async () => {
        getBranchRules.mockResolvedValue(rules(reviewRule(1)));
        await checker.check(octokit, "o", "r", "release-1", "main");
        getBranchRules.mockResolvedValue(rules());
        now += 59_000;
        expect(await checker.check(octokit, "o", "r", "release-1", "main")).toMatchObject({trusted: true});
        expect(getBranchRules).toHaveBeenCalledTimes(1);
        now += 2_000;
        expect(await checker.check(octokit, "o", "r", "release-1", "main")).toMatchObject({trusted: false});
        expect(getBranchRules).toHaveBeenCalledTimes(2);
    });

    it("does not cache an API error", async () => {
        getBranchRules.mockRejectedValueOnce(httpError(502));
        expect(await checker.check(octokit, "o", "r", "release-1", "main")).toMatchObject({trusted: false});
        getBranchRules.mockResolvedValue(rules(reviewRule(1)));
        expect(await checker.check(octokit, "o", "r", "release-1", "main")).toMatchObject({trusted: true});
    });
});
