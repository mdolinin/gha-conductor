/**
 * @octokit/request parses integers beyond Number.MAX_SAFE_INTEGER as bigint, so its types declare REST ids as
 * `number | bigint`. The ids stored and compared here are plain numbers; a bigint id could not be converted
 * without losing precision, so it is rejected instead of silently corrupted.
 */
export function githubId(id: number | bigint): number {
    if (typeof id === "bigint") {
        throw new RangeError(`GitHub id ${id} exceeds the safe integer range`);
    }
    return id;
}
