export function resolveBuildBranch(checkoutBranch: string) {
  return (
    process.env.OPENCODE_BUILD_BRANCH ||
    process.env.CI_MERGE_REQUEST_SOURCE_BRANCH_NAME ||
    process.env.CI_COMMIT_BRANCH ||
    process.env.GITHUB_HEAD_REF ||
    (process.env.GITHUB_REF_TYPE === "branch" && process.env.GITHUB_REF_NAME) ||
    checkoutBranch
  )
}
